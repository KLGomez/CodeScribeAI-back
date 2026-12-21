/* Usar solo con Mongo y Redis temporales, sin datos de aplicación. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { Queue } = require('bullmq');
const { ConfigService } = require('@nestjs/config');
const { UserSchema } = require('../dist/modules/users/schemas/user.schema');
const {
  DocumentationSchema,
} = require('../dist/modules/documentation/schemas/documentation.schema');
const { JobSchema } = require('../dist/modules/jobs/schemas/job.schema');
const { UsersService } = require('../dist/modules/users/users.service');
const { JobsService } = require('../dist/modules/jobs/jobs.service');
const { JobsRecovery } = require('../dist/modules/jobs/jobs.recovery');
const { JobsProcessor } = require('../dist/modules/jobs/jobs.processor');
const { DocumentationService } = require('../dist/modules/documentation/documentation.service');
const { RedisService } = require('../dist/common/redis/redis.service');

test('Consistencia con MongoDB standalone y Redis', async (t) => {
  const host = '127.0.0.1';
  const port = 37130;
  const name = 'phase1_' + Date.now();
  const db = await mongoose
    .createConnection('mongodb://127.0.0.1:37129/' + name, { serverSelectionTimeoutMS: 10000 })
    .asPromise();
  const config = new ConfigService({
    redis: { host, port },
    ops: {
      maxDailyGlobalRequests: 1000,
      maxDailyGlobalAnalyses: 1000,
      maxDailyUsdCap: 100,
      maxDailyGlobalTokens: 25000000,
    },
  });
  const redis = new RedisService(config);
  const queue = new Queue(name, { connection: { host, port } });
  t.after(async () => {
    await queue.close();
    await redis.onModuleDestroy();
    await db.dropDatabase();
    await db.close();
  });
  const U = db.model('User', UserSchema);
  const D = db.model('Documentation', DocumentationSchema);
  const J = db.model('Job', JobSchema);
  const users = new UsersService(U, D, J, null, queue, config);
  let revision = null;
  const jobs = new JobsService(J, queue, users, config, redis, {
    publicRevision: async () => revision,
  });
  const docs = new DocumentationService(D, U);
  const recovery = new JobsRecovery(J, queue, jobs, docs);
  await Promise.all([U.init(), D.init(), jobs.onApplicationBootstrap()]);
  assert.equal(await redis.ping(), true);
  const createUser = async (id, extra = {}) =>
    (await U.create({ githubId: id, username: id, ...extra })).id;
  const url = 'https://github.com/team/project';
  const count = async (id) => (await U.findById(id)).analysisCount;
  const stale = async (job) => {
    await J.collection.updateOne({ _id: job._id }, { $set: { updatedAt: new Date(0) } });
    await (await queue.getJob(job.id)).remove();
  };
  await t.test(
    '20 solicitudes equivalentes devuelven un solo trabajo y una sola reserva',
    async () => {
      const id = await createUser('same');
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          jobs.create(id, i % 2 ? url : url.replace('team', 'TEAM') + '.git/'),
        ),
      );
      assert.equal(new Set(results.map((job) => job.id)).size, 1);
      assert.equal(await count(id), 1);
      assert.equal(await queue.getWaitingCount(), 1);
      await jobs.updateStatus(results[0].id, 'error');
      assert.equal(await count(id), 0);
      assert.equal(await jobs.updateStatus(results[0].id, 'processing'), false);
    },
  );
  for (const [plan, limit] of [
    ['free', 5],
    ['demo', 2],
  ]) {
    await t.test('respeta cupos simultáneos de ' + plan, async () => {
      const id = await createUser(plan, { isDemo: plan === 'demo' });
      const results = await Promise.allSettled(
        Array.from({ length: 15 }, (_, i) => jobs.create(id, url + i)),
      );
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, limit);
      for (const result of results)
        if (result.status === 'rejected') assert.equal(result.reason.status, 403);
      assert.equal(await count(id), limit);
      assert.equal(
        await J.countDocuments({ userId: new mongoose.Types.ObjectId(id), status: 'queued' }),
        limit,
      );
    });
  }
  await t.test('un rechazo de Redis no incrementa otros contadores', async () => {
    const entries = [
      { key: name, amount: 1, limit: 100, ttl: 90 },
      { key: name + 'tokens', amount: 10, limit: 20, ttl: 90 },
    ];
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => redis.reserveBudget(name + i, entries)),
    );
    assert.equal(results.filter((r) => r === null).length, 2);
    assert.equal(await redis.get(name), '2');
    const key = name + results.indexOf(null);
    await Promise.all([redis.refundBudget(key), redis.refundBudget(key)]);
    assert.equal(await redis.get(name), '1');
    assert.equal(await redis.get(name + 'tokens'), '10');
  });
  await t.test('reintento después de persistir, doble borrado y liberación', async () => {
    const id = await createUser('retry');
    const job = await jobs.create(id, url);
    const doc = await docs.create({ jobId: job.id, userId: id, repoUrl: url, content: 'original' });
    const processor = new JobsProcessor(jobs, { analyze: assert.fail }, docs, users, config);
    await processor.process(await queue.getJob(job.id));
    const completed = await J.findById(job.id);
    assert.equal(completed.status, 'done');
    assert.equal(completed.documentationId, doc.id);
    assert.equal(await count(id), 1);
    await jobs.create(id, url);
    const deletions = await Promise.allSettled([docs.delete(doc.id, id), docs.delete(doc.id, id)]);
    assert.equal(deletions.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await count(id), 1);
  });
  await t.test('un fallo real de cierre no repite la llamada al motor', async () => {
    const id = await createUser('partial');
    const job = await jobs.create(id, url);
    const item = await queue.getJob(job.id);
    let calls = 0;
    const ai = {
      waitUntilReady: async () => {},
      analyze: async () => {
        calls++;
        return { markdown: 'resultado', sections: [], tokensUsed: 42 };
      },
    };
    const interrupted = Object.create(jobs);
    interrupted.complete = async () => {
      throw new Error('cierre interrumpido');
    };
    await assert.rejects(
      new JobsProcessor(interrupted, ai, docs, users, config).process(item),
      /cierre interrumpido/,
    );
    await new JobsProcessor(jobs, ai, docs, users, config).process(item);
    assert.equal(calls, 1);
    assert.equal(await D.countDocuments({ jobId: job._id }), 1);
    assert.equal((await J.findById(job.id)).tokensUsed, 42);
    assert.equal(await count(id), 1);
  });
  await t.test('reconcilia cuentas anteriores y conserva trabajos en espera', async () => {
    const id = await createUser('legacy', { analysisCount: 5 });
    const legacyId = new mongoose.Types.ObjectId();
    await docs.create({ jobId: legacyId, userId: id, repoUrl: url, content: 'antiguo' });
    const job = await jobs.create(id, url);
    assert.equal(await count(id), 2);
    await J.collection.updateOne({ _id: job._id }, { $set: { updatedAt: new Date(0) } });
    await recovery.recover();
    assert.equal((await J.findById(job.id)).status, 'queued');
    assert.ok(await queue.getJob(job.id));
  });
  await t.test('si la cola rechaza el trabajo se devuelven ambos cupos', async () => {
    const id = await createUser('offline');
    const key = 'ops:daily_requests:' + new Date().toISOString().slice(0, 10);
    const before = await redis.get(key);
    const offline = new JobsService(
      J,
      {
        add: async () => {
          throw new Error('cola desconectada');
        },
      },
      users,
      config,
      redis,
    );
    await assert.rejects(offline.create(id, url), { status: 503 });
    assert.equal(await count(id), 0);
    assert.equal(await redis.get(key), before);
    assert.equal((await jobs.create(id, url)).status, 'queued');
  });
  const modelCall = {
    model: 'fake',
    inputTokens: 12,
    outputTokens: 8,
    totalTokens: 20,
    completed: true,
  };
  await t.test(
    'concilia consumo, reutiliza por usuario y conserva el histórico tras borrar',
    async () => {
      const id = await createUser('meter');
      const date = new Date().toISOString().slice(0, 10);
      const tokens = 'ops:daily_tokens:' + date;
      const requests = 'ops:daily_requests:' + date;
      const before = Number(await redis.get(tokens));
      const requestBefore = Number(await redis.get(requests));
      const job = await jobs.create(id, url);
      revision = 'a'.repeat(40);
      const ai = {
        waitUntilReady: async () => {},
        analyze: async () => ({
          markdown: 'doc',
          sections: [],
          tokensUsed: 999,
          commitSha: revision,
          calls: [modelCall, modelCall],
        }),
      };
      await new JobsProcessor(jobs, ai, docs, users, config).process(await queue.getJob(job.id));
      await jobs.recordUsage(job.id, [modelCall]);
      await jobs.settleUsage(job.id, 40, 2, false);
      assert.equal(Number(await redis.get(tokens)), before + 40);
      assert.equal(Number(await redis.get(requests)), requestBefore + 2);
      assert.equal((await jobs.create(id, url + '.git')).id, job.id);
      assert.equal(await count(id), 1);
      assert.equal(Number(await redis.get(tokens)), before + 40);
      const other = await createUser('different');
      assert.notEqual((await jobs.create(other, url)).id, job.id);
      const doc = await docs.findByJob(job.id, id);
      await docs.delete(doc.id, id);
      assert.deepEqual(await users.usage(id), {
        analyses: 1,
        calls: 2,
        inputTokens: 24,
        outputTokens: 16,
        totalTokens: 40,
        incomplete: 0,
      });
      assert.notEqual((await jobs.create(id, url)).id, job.id);
    },
  );
  await t.test('no reutiliza si cambia la revisión o no se puede verificar', async () => {
    for (const next of [null, 'b'.repeat(40)]) {
      const id = await createUser('changed' + next);
      const job = await jobs.create(id, url);
      const ai = {
        waitUntilReady: async () => {},
        analyze: async () => ({
          markdown: 'doc',
          sections: [],
          commitSha: 'a'.repeat(40),
          calls: [modelCall],
        }),
      };
      await new JobsProcessor(jobs, ai, docs, users, config).process(await queue.getJob(job.id));
      revision = next;
      assert.notEqual((await jobs.create(id, url)).id, job.id);
    }
  });
  await t.test('conciliación diferida tras fallo de Redis y métricas incompletas', async () => {
    const id = await createUser('incomplete');
    const job = await jobs.create(id, url);
    const key = 'ops:daily_tokens:' + new Date().toISOString().slice(0, 10);
    const reserved = await redis.get(key);
    await jobs.updateStatus(job.id, 'processing');
    assert.equal(await jobs.claimDispatch(job.id), true);
    assert.equal(await jobs.claimDispatch(job.id), false);
    const interrupted = Object.create(jobs);
    interrupted.redisService = {
      settleBudget: async () => {
        throw new Error('interrupción');
      },
    };
    await interrupted.recordUsage(job.id, [
      modelCall,
      { model: 'fake', totalTokens: null, completed: false },
    ]);
    assert.equal((await J.findById(job.id)).usagePending, true);
    await recovery.recover();
    assert.equal((await J.findById(job.id)).usagePending, undefined);
    assert.equal(await redis.get(key), reserved);
    assert.equal((await users.usage(id)).incomplete, 1);
  });
  await t.test(
    'arranque fallido devuelve el presupuesto sin despachar ni duplicar devoluciones',
    async () => {
      const id = await createUser('cold');
      const key = 'ops:daily_requests:' + new Date().toISOString().slice(0, 10);
      const before = await redis.get(key);
      const job = await jobs.create(id, url);
      const item = await queue.getJob(job.id);
      const ai = {
        waitUntilReady: async () => {
          throw new Error('cold');
        },
        analyze: assert.fail,
      };
      await assert.rejects(new JobsProcessor(jobs, ai, docs, users, config).process(item));
      assert.equal((await J.findById(job.id)).dispatched, undefined);
      assert.equal(await count(id), 0);
      assert.equal(await redis.get(key), before);
      await jobs.updateStatus(job.id, 'error');
      assert.equal(await redis.get(key), before);
    },
  );
  await t.test('solo el motor que confirma cero llamadas permite devolver un envío', async () => {
    const { HttpException } = require('@nestjs/common');
    const key = 'ops:daily_requests:' + new Date().toISOString().slice(0, 10);
    for (const reply of [{ calls: [] }, {}]) {
      const id = await createUser('zero-' + String(!!reply.calls));
      const before = Number(await redis.get(key));
      const job = await jobs.create(id, url);
      const ai = {
        waitUntilReady: async () => {},
        analyze: async () => {
          throw new HttpException({ errorCode: 'AI_UNAVAILABLE', ...reply }, 502);
        },
      };
      const item = await queue.getJob(job.id);
      await assert.rejects(new JobsProcessor(jobs, ai, docs, users, config).process(item));
      assert.equal(Number(await redis.get(key)), before + (reply.calls ? 0 : 1));
      if (!reply.calls) {
        await jobs.reconcileUnsent(job.id);
        await recovery.recover();
        await jobs.reconcileUnsent(job.id);
        await recovery.recover();
        assert.equal(Number(await redis.get(key)), before);
      }
      assert.equal(await count(id), 0);
    }
  });
  await t.test('recupera el cupo si Redis falla durante la devolución', async () => {
    const id = await createUser('redis-cold');
    const key = 'ops:daily_requests:' + new Date().toISOString().slice(0, 10);
    const before = Number(await redis.get(key));
    const job = await jobs.create(id, url);
    const offline = Object.create(jobs);
    offline.redisService = {
      refundBudget: async () => {
        throw new Error('offline');
      },
    };
    await offline.updateStatus(job.id, 'error', {}, false, true);
    assert.equal((await J.findById(job.id)).refundPending, true);
    await recovery.recover();
    assert.equal((await J.findById(job.id)).refundPending, undefined);
    assert.equal(Number(await redis.get(key)), before);
  });
  await t.test('un trabajo vencido no invoca a Gemini', async () => {
    const id = await createUser('expired');
    const key = 'ops:daily_tokens:' + new Date().toISOString().slice(0, 10);
    const before = await redis.get(key);
    const job = await jobs.create(id, url);
    const item = await queue.getJob(job.id);
    item.data.deadline = Date.now() - 1;
    let called = false;
    const ai = {
      waitUntilReady: async () => {},
      analyze: async () => {
        called = true;
      },
    };
    await assert.rejects(new JobsProcessor(jobs, ai, docs, users, config).process(item));
    assert.equal(called, false);
    assert.equal(await redis.get(key), before);
    const waiting = await jobs.create(id, url + 'waiting');
    await J.updateOne({ _id: waiting.id }, { $set: { deadlineAt: new Date(0) } });
    await recovery.recover();
    assert.equal((await J.findById(waiting.id)).errorCode, 'AI_TIMEOUT');
    assert.equal(await redis.get(key), before);
    assert.equal((await J.findById(job.id)).errorCode, 'AI_TIMEOUT');
    assert.equal(await count(id), 0);
  });
  await t.test(
    'AI_BUSY permite un segundo envío y el error del motor conserva el consumo',
    async () => {
      const id = await createUser('busy');
      const job = await jobs.create(id, url);
      const item = await queue.getJob(job.id);
      const { HttpException } = require('@nestjs/common');
      const busy = {
        waitUntilReady: async () => {},
        analyze: async () => {
          throw new HttpException({ errorCode: 'AI_BUSY' }, 503);
        },
      };
      await assert.rejects(new JobsProcessor(jobs, busy, docs, users, config).process(item));
      assert.equal((await J.findById(job.id)).dispatched, false);
      const failure = {
        waitUntilReady: async () => {},
        analyze: async () => {
          throw new HttpException({ errorCode: 'AI_TIMEOUT', calls: [modelCall] }, 504);
        },
      };
      await assert.rejects(new JobsProcessor(jobs, failure, docs, users, config).process(item));
      assert.equal((await J.findById(job.id)).status, 'error');
      assert.equal((await users.usage(id)).totalTokens, 20);
      assert.equal(await count(id), 0);
    },
  );
  await t.test(
    'solo el propietario cancela en cola y el reintento devuelve una única reserva',
    async () => {
      const id = await createUser('cancel');
      const other = await createUser('outsider');
      const key = 'ops:daily_tokens:' + new Date().toISOString().slice(0, 10);
      const before = await redis.get(key);
      const job = await jobs.create(id, url);
      assert.equal((await jobs.active(id)).length, 1);
      assert.equal((await jobs.active(other)).length, 0);
      await assert.rejects(jobs.cancel(job.id, other), { status: 404 });
      await Promise.all([jobs.cancel(job.id, id), jobs.cancel(job.id, id)]);
      assert.equal((await jobs.active(id)).length, 0);
      assert.equal(await jobs.updateStatus(job.id, 'processing'), false);
      assert.equal(await queue.getJob(job.id), undefined);
      assert.equal(await count(id), 0);
      assert.equal(await redis.get(key), before);
      const running = await jobs.create(id, url);
      await jobs.updateStatus(running.id, 'processing');
      await assert.rejects(jobs.cancel(running.id, id), { status: 409 });
      assert.equal(await count(id), 1);
    },
  );
  await t.test('recupera trabajo sin cola y completa documento huérfano', async () => {
    const id = await createUser('restart');
    const job = await jobs.create(id, url);
    await stale(job);
    await recovery.recover();
    assert.ok(await queue.getJob(job.id));
    await jobs.updateStatus(job.id, 'processing');
    await docs.create({ jobId: job.id, userId: id, repoUrl: url, content: 'saved' });
    await stale(job);
    await recovery.recover();
    assert.equal((await J.findById(job.id)).status, 'done');
    assert.equal(await count(id), 1);
    await D.deleteOne({ jobId: job._id });
    await users.prepareQuota(id);
    assert.equal(await count(id), 0);
  });
});
