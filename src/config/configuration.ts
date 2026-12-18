export function validateProductionConfig(env: Record<string, string | undefined>) {
  const missing: string[] = [];
  const requiredKeys = [
    'JWT_SECRET',
    'AI_SERVICE_SECRET',
    'GITHUB_TOKEN_ENCRYPTION_KEY',
    'MONGODB_URI',
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'FRONTEND_URL',
  ];

  const notionKeys = [
    'NOTION_CLIENT_ID',
    'NOTION_CLIENT_SECRET',
    'NOTION_REDIRECT_URI',
  ];
  const notionEnabled = env.NOTION_ENABLED === 'true';
  const hasAnyNotionKey = notionKeys.some(
    (key) => env[key] && env[key]!.trim() !== '',
  );
  const validateNotion = notionEnabled || hasAnyNotionKey;

  const keysToValidate = validateNotion
    ? [...requiredKeys, ...notionKeys]
    : requiredKeys;

  for (const key of keysToValidate) {
    if (!env[key] || env[key].trim() === '') {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `[ConfigError] Variables de entorno críticas ausentes en producción: ${missing.join(', ')}`,
    );
  }

  const jwtSecret = env.JWT_SECRET!;
  if (jwtSecret.length < 32) {
    throw new Error(
      `[ConfigError] JWT_SECRET debe tener al menos 32 caracteres (actual: ${jwtSecret.length})`,
    );
  }

  const encKey = env.GITHUB_TOKEN_ENCRYPTION_KEY!;
  const keyBytes = Buffer.byteLength(encKey, 'utf8');
  if (keyBytes !== 32) {
    throw new Error(
      `[ConfigError] GITHUB_TOKEN_ENCRYPTION_KEY debe medir exactamente 32 bytes (actual: ${keyBytes} bytes)`,
    );
  }

  const frontendUrl = env.FRONTEND_URL!;
  if (frontendUrl.includes('localhost') || frontendUrl.includes('127.0.0.1')) {
    throw new Error(
      `[ConfigError] FRONTEND_URL no puede apuntar a localhost en producción: ${frontendUrl}`,
    );
  }

  if (validateNotion) {
    const notionRedirectUri = env.NOTION_REDIRECT_URI!;
    let parsedNotionUrl: URL;
    try {
      parsedNotionUrl = new URL(notionRedirectUri);
      if (!['http:', 'https:'].includes(parsedNotionUrl.protocol)) {
        throw new Error('invalid protocol');
      }
    } catch {
      throw new Error(
        '[ConfigError] NOTION_REDIRECT_URI debe ser una URL válida (http o https)',
      );
    }
    if (
      parsedNotionUrl.hostname === 'localhost' ||
      parsedNotionUrl.hostname === '127.0.0.1'
    ) {
      throw new Error(
        '[ConfigError] NOTION_REDIRECT_URI no puede apuntar a localhost en producción',
      );
    }
  }

  const KNOWN_PLACEHOLDERS = [
    'dev_jwt_secret_codescribe_local_only',
    'dev_jwt_secret_codescribe_local_only_32_chars!',
    'fallback_secret_change_me',
    'super_secret_jwt_key_codescribe',
    'dev_ai_secret_codescribe_local_only',
    'shared_secret',
    'dev_encryption_key_32_bytes_ok!',
    'dev_encryption_key_32_bytes_ok!!',
    '12345678901234567890123456789012',
    'tu_github_client_id',
    'tu_github_client_secret',
    'tu_clave_de_google_gemini',
    'tu_notion_client_id',
    'tu_notion_client_secret',
  ];

  for (const key of keysToValidate) {
    const val = env[key]!;
    const lower = val.toLowerCase();
    if (
      KNOWN_PLACEHOLDERS.includes(val) ||
      lower.includes('change_me') ||
      lower.includes('changeme') ||
      lower.includes('placeholder')
    ) {
      throw new Error(
        `[ConfigError] ${key} contiene un valor por defecto o placeholder no permitido en producción`,
      );
    }
  }
}

export default () => {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  if (isProd) {
    validateProductionConfig(process.env);
  }

  const jwtSecret = process.env.JWT_SECRET;
  const aiSecret = process.env.AI_SERVICE_SECRET;
  const encKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;

  if (encKey && encKey.trim() !== '') {
    const keyBytes = Buffer.byteLength(encKey, 'utf8');
    if (keyBytes !== 32) {
      throw new Error(
        `[ConfigError] GITHUB_TOKEN_ENCRYPTION_KEY debe medir exactamente 32 bytes (actual: ${keyBytes} bytes)`,
      );
    }
  }

  return {
    port: parseInt(process.env.PORT, 10) || 3001,
    nodeEnv,
    frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
    trustProxy: process.env.TRUST_PROXY
      ? parseInt(process.env.TRUST_PROXY, 10)
      : (isProd ? 1 : false),
    mongodb: {
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/codescribe',
    },
    jwt: {
      secret: jwtSecret || 'dev_jwt_secret_codescribe_local_only_32_chars!',
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID,
      clientSecret: process.env.GITHUB_CLIENT_SECRET,
      callbackUrl:
        process.env.GITHUB_CALLBACK_URL ||
        'http://localhost:3001/api/auth/github/callback',
    },
    notion: {
      enabled: process.env.NOTION_ENABLED === 'true',
      clientId: process.env.NOTION_CLIENT_ID,
      clientSecret: process.env.NOTION_CLIENT_SECRET,
      redirectUri:
        process.env.NOTION_REDIRECT_URI ||
        'http://localhost:5173/auth/notion/callback',
    },
    redis: {
      username: process.env.REDIS_USERNAME || undefined,
      tls: process.env.REDIS_TLS === 'true',
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT, 10) || 6379,
      password: process.env.REDIS_PASSWORD || undefined,
    },
    aiService: {
      url: process.env.AI_SERVICE_URL || 'http://localhost:8000',
      secret: aiSecret || 'dev_ai_secret_codescribe_local_only',
    },
    githubTokenEncryptionKey:
      encKey && encKey.trim() !== '' ? encKey : 'dev_encryption_key_32_bytes_ok!!',
    throttle: {
      ttl: parseInt(process.env.THROTTLE_TTL, 10) || 60,
      limit: parseInt(process.env.THROTTLE_LIMIT, 10) || 100,
    },
    demo: {
      analysisLimit: parseInt(process.env.DEMO_ANALYSIS_LIMIT, 10) || 2,
      dailyAnalysisLimit: parseInt(process.env.DEMO_DAILY_ANALYSIS_LIMIT, 10) || 50,
    },
    ops: {
      pauseAnalyses: process.env.PAUSE_ANALYSES === 'true',
      demoEnabled: process.env.DEMO_ENABLED === 'true',
      maxDailyGlobalAnalyses: parseInt(process.env.MAX_DAILY_GLOBAL_ANALYSES || '40', 10),
      maxDailyGlobalRequests: parseInt(
        process.env.MAX_DAILY_GLOBAL_REQUESTS ||
          process.env.MAX_DAILY_GLOBAL_ANALYSES ||
          '40',
        10,
      ),
      maxDailyGlobalTokens: parseInt(
        process.env.MAX_DAILY_GLOBAL_TOKENS || '1500000',
        10,
      ),
      estimatedTokensPerAnalysis: parseInt(
        process.env.ESTIMATED_TOKENS_PER_ANALYSIS || '25000',
        10,
      ),
      maxDailyUsdCap: parseFloat(process.env.MAX_DAILY_USD_CAP || '2.0'),
      maxMonthlyUsdCap: parseFloat(process.env.MAX_MONTHLY_USD_CAP || '20.0'),
      estimatedCostPerAnalysisUsd: parseFloat(
        process.env.ESTIMATED_COST_PER_ANALYSIS_USD || '0.05',
      ),
    },
  };
};
