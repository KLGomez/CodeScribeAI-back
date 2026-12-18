import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import configuration, { validateProductionConfig } from './configuration';

describe('Configuration & Production Validation (B-3)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('activa Redis TLS y conserva el usuario del proveedor', () => {
    process.env.REDIS_TLS = 'true';
    process.env.REDIS_USERNAME = 'staging';
    expect(configuration().redis).toMatchObject({ tls: true, username: 'staging' });
  });

  it('mantiene la conexión local sin TLS cuando se omite la variable', () => {
    delete process.env.REDIS_TLS;
    expect(configuration().redis.tls).toBe(false);
  });

  const validProductionEnv: Record<string, string> = {
    NODE_ENV: 'production',
    JWT_SECRET: 'a_very_secure_jwt_secret_key_that_has_more_than_32_characters_ok',
    AI_SERVICE_SECRET: 'prod_ai_internal_communication_secret_token_123',
    GITHUB_TOKEN_ENCRYPTION_KEY: '123456789012345678901234567890ab', // 32 bytes exactly
    MONGODB_URI: 'mongodb+srv://admin:pass@cluster.mongodb.net/codescribe',
    GITHUB_CLIENT_ID: 'github_client_id_real_prod_123',
    GITHUB_CLIENT_SECRET: 'github_client_secret_real_prod_456',
    FRONTEND_URL: 'https://codescribe.app',
    NOTION_CLIENT_ID: 'notion_client_id_real_prod_789',
    NOTION_CLIENT_SECRET: 'notion_client_secret_real_prod_012',
    NOTION_REDIRECT_URI: 'https://codescribe.app/integrations/notion/callback',
  };

  it('debe validar exitosamente cuando todas las variables de producción son válidas', () => {
    expect(() => validateProductionConfig(validProductionEnv)).not.toThrow();
  });

  it('debe fallar si faltan variables de entorno críticas en producción', () => {
    const incompleteEnv = { ...validProductionEnv };
    delete incompleteEnv.JWT_SECRET;
    delete incompleteEnv.MONGODB_URI;

    expect(() => validateProductionConfig(incompleteEnv)).toThrow(
      /Variables de entorno críticas ausentes en producción: JWT_SECRET, MONGODB_URI/,
    );
  });

  it('debe validar exitosamente en producción sin Notion si NOTION_ENABLED no está activo ni hay claves parciales', () => {
    const noNotionEnv = { ...validProductionEnv };
    delete noNotionEnv.NOTION_CLIENT_ID;
    delete noNotionEnv.NOTION_CLIENT_SECRET;
    delete noNotionEnv.NOTION_REDIRECT_URI;

    expect(() => validateProductionConfig(noNotionEnv)).not.toThrow();
  });

  it('debe fallar si NOTION_ENABLED=true y faltan credenciales de Notion en producción', () => {
    const partialNotionEnv = { ...validProductionEnv, NOTION_ENABLED: 'true' };
    delete partialNotionEnv.NOTION_CLIENT_ID;
    delete partialNotionEnv.NOTION_CLIENT_SECRET;
    delete partialNotionEnv.NOTION_REDIRECT_URI;

    expect(() => validateProductionConfig(partialNotionEnv)).toThrow(
      /Variables de entorno críticas ausentes en producción: NOTION_CLIENT_ID, NOTION_CLIENT_SECRET, NOTION_REDIRECT_URI/,
    );
  });

  it('debe fallar si se proveen credenciales parciales de Notion en producción', () => {
    const noNotionEnv = { ...validProductionEnv };
    delete noNotionEnv.NOTION_CLIENT_ID;

    expect(() => validateProductionConfig(noNotionEnv)).toThrow(
      /Variables de entorno críticas ausentes en producción: NOTION_CLIENT_ID/,
    );
  });

  it('debe fallar si NOTION_REDIRECT_URI no es una URL válida en producción', () => {
    const badNotionUrlEnv = {
      ...validProductionEnv,
      NOTION_REDIRECT_URI: 'not-a-valid-url',
    };

    expect(() => validateProductionConfig(badNotionUrlEnv)).toThrow(
      /NOTION_REDIRECT_URI debe ser una URL válida/,
    );
  });

  it('debe fallar si JWT_SECRET tiene menos de 32 caracteres', () => {
    const shortJwtEnv = { ...validProductionEnv, JWT_SECRET: 'short_key_under_32' };

    expect(() => validateProductionConfig(shortJwtEnv)).toThrow(
      /JWT_SECRET debe tener al menos 32 caracteres/,
    );
  });

  it('debe fallar si GITHUB_TOKEN_ENCRYPTION_KEY no mide exactamente 32 bytes', () => {
    const wrongKeyEnv = {
      ...validProductionEnv,
      GITHUB_TOKEN_ENCRYPTION_KEY: 'demasiado_corta_para_32_bytes',
    };

    expect(() => validateProductionConfig(wrongKeyEnv)).toThrow(
      /GITHUB_TOKEN_ENCRYPTION_KEY debe medir exactamente 32 bytes/,
    );
  });

  it('debe fallar si FRONTEND_URL apunta a localhost o 127.0.0.1 en producción', () => {
    const localhostEnv = {
      ...validProductionEnv,
      FRONTEND_URL: 'http://localhost:5173',
    };

    expect(() => validateProductionConfig(localhostEnv)).toThrow(
      /FRONTEND_URL no puede apuntar a localhost en producción/,
    );
  });

  it('debe fallar si alguna variable contiene placeholders o valores por defecto de desarrollo sin exponer el secreto', () => {
    const placeholderEnv = {
      ...validProductionEnv,
      GITHUB_TOKEN_ENCRYPTION_KEY: '12345678901234567890123456789012',
    };

    expect(() => validateProductionConfig(placeholderEnv)).toThrow(
      /GITHUB_TOKEN_ENCRYPTION_KEY contiene un valor por defecto o placeholder no permitido en producción$/,
    );
  });

  it('debe fallar si una variable contiene "CHANGE_ME" en producción sin imprimir el valor secreto', () => {
    const secretVal = 'CHANGE_ME_NOW_PLEASE_SECURE_SECRET_123';
    const changeMeEnv = {
      ...validProductionEnv,
      AI_SERVICE_SECRET: secretVal,
    };

    let caughtError: Error | null = null;
    try {
      validateProductionConfig(changeMeEnv);
    } catch (err: any) {
      caughtError = err;
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).toMatch(
      /AI_SERVICE_SECRET contiene un valor por defecto o placeholder no permitido/,
    );
    expect(caughtError!.message).not.toContain(secretVal);
  });

  it('en desarrollo no debe lanzar excepción aunque falten variables y debe usar fallback de 32 bytes y defaults ops', () => {
    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = '';
    delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
    delete process.env.NOTION_REDIRECT_URI;
    const config = configuration();

    expect(config.nodeEnv).toBe('development');
    expect(config.jwt.secret).toBeDefined();
    expect(config.throttle.limit).toBe(100);
    expect(Buffer.byteLength(config.githubTokenEncryptionKey, 'utf8')).toBe(32);
    expect(config.notion.redirectUri).toBe('http://localhost:5173/auth/notion/callback');
    expect(config.ops).toEqual({
      pauseAnalyses: false,
      demoEnabled: false,
      maxDailyGlobalAnalyses: 40,
      maxDailyGlobalRequests: 40,
      maxDailyGlobalTokens: 1500000,
      estimatedTokensPerAnalysis: 25000,
      maxDailyUsdCap: 2.0,
      maxMonthlyUsdCap: 20.0,
      estimatedCostPerAnalysisUsd: 0.05,
    });
  });

  it('debe respetar MAX_DAILY_GLOBAL_REQUESTS, MAX_DAILY_GLOBAL_TOKENS y ESTIMATED_TOKENS_PER_ANALYSIS (S-2.3)', () => {
    process.env.NODE_ENV = 'development';
    process.env.MAX_DAILY_GLOBAL_REQUESTS = '60';
    process.env.MAX_DAILY_GLOBAL_TOKENS = '2000000';
    process.env.ESTIMATED_TOKENS_PER_ANALYSIS = '30000';

    const config = configuration();
    expect(config.ops.maxDailyGlobalRequests).toBe(60);
    expect(config.ops.maxDailyGlobalTokens).toBe(2000000);
    expect(config.ops.estimatedTokensPerAnalysis).toBe(30000);
  });

  it('debe usar MAX_DAILY_GLOBAL_ANALYSES como fallback de maxDailyGlobalRequests si MAX_DAILY_GLOBAL_REQUESTS no está definida', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.MAX_DAILY_GLOBAL_REQUESTS;
    process.env.MAX_DAILY_GLOBAL_ANALYSES = '25';

    const config = configuration();
    expect(config.ops.maxDailyGlobalRequests).toBe(25);
  });

  it('debe lanzar error explícito en desarrollo si GITHUB_TOKEN_ENCRYPTION_KEY se provee con longitud distinta de 32 bytes', () => {
    process.env.NODE_ENV = 'development';
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = 'clave_invalida_corta';

    expect(() => configuration()).toThrow(
      /GITHUB_TOKEN_ENCRYPTION_KEY debe medir exactamente 32 bytes/,
    );
  });
});
