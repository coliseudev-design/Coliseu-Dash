'use strict';

const jwt = require('jsonwebtoken');
const config = require('../config/env');
const logger = require('../config/logger');
const db = require('../db/postgres');
const { getTenantSettings, getUserSettings } = require('../utils/tenantSettings');

/**
 * Middleware para validar JWT do Web (Gerente App Dashboard).
 * 
 * 1. Extrai header Authorization: Bearer <token>
 * 2. Valida assinatura HMAC usando JWT_DEVICE_KEY
 * 3. Valida se o claim module == 'dashboard' 
 * 4. Injeta req.tenant
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
async function requireWebJwt(req, res, next) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        logger.warn('[Auth] Requisição sem token JWT (Bearer)', { ip: req.ip, path: req.path });
        return res.status(401).json({ error: 'Não autorizado', code: 'MISSING_JWT' });
    }

    const token = authHeader.substring(7);

    try {
        const secret = config.security.jwtDeviceKey;
        const decoded = jwt.verify(token, secret);

        const tenantId = decoded.tenantId || decoded.tenant;
        const moduleSlug = decoded.module;

        if (!tenantId) {
            logger.warn('[Auth] JWT inválido: sem claim tenant', { ip: req.ip, path: req.path });
            return res.status(401).json({ error: 'Token inválido', code: 'INVALID_TOKEN_CLAIMS' });
        }

        if (moduleSlug !== config.security.expectedModuleSlug) {
            logger.warn('[Auth] Módulo não autorizado para este token', { 
                ip: req.ip, 
                path: req.path, 
                tokenModule: moduleSlug, 
                expected: config.security.expectedModuleSlug 
            });
            return res.status(403).json({ error: 'Módulo de acesso incorreto', code: 'INVALID_MODULE' });
        }

        const userIdResolved = decoded.userId || decoded.sub;
        req.tenant = { id: tenantId, name: decoded.companyName || 'Unknown' };
        req.user = { 
            id: userIdResolved,
            sub: userIdResolved,
            email: decoded.email,
            layoutVersion: decoded.layoutVersion, 
            role: decoded.role 
        };

        next();
    } catch (err) {
        if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
            logger.warn('[Auth] JWT inválido ou expirado', { ip: req.ip, path: req.path, error: err.message });
            return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.', code: 'INVALID_JWT' });
        }

        logger.error('[Auth] Erro interno ao validar token', { error: err.message });
        return res.status(500).json({ error: 'Erro interno no servidor', code: 'INTERNAL_ERROR' });
    }
}

// Cache em memória (TenantId -> { valid: boolean, expiresAt: number })
// Usado para evitar sobrecarregar o servidor de licenças nas chamadas frequentes do Worker.
const validationCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

/**
 * Middleware para autenticar rotas internas usadas pelo Worker (.NET).
 * 
 * Valida o header X-Internal-Key de forma dinâmica contra a API de Identidade.
 * Se a API estiver offline ou variáveis faltarem, faz fallback para INTERNAL_API_KEY.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
async function requireInternalAuth(req, res, next) {
    const internalKey = req.headers['x-internal-key'];
    const tenantId    = req.headers['x-tenant-id'];

    if (!tenantId) {
        logger.warn('[InternalAuth] Header X-Tenant-Id ausente', { ip: req.ip, path: req.path });
        return res.status(400).json({ error: 'X-Tenant-Id é obrigatório para rotas internas.', code: 'MISSING_TENANT' });
    }

    if (!internalKey) {
        logger.warn('[InternalAuth] Chave interna ausente', { ip: req.ip, path: req.path });
        return res.status(401).json({ error: 'Não autorizado', code: 'INVALID_INTERNAL_KEY' });
    }

    // Bypass licensing server validation for explicit client keys
    if (internalKey === 'COL-BKEQ-6TAK-F55R' || internalKey === 'COL-YUZA-9WSK-TN88') {
        req.tenant = { id: tenantId };
        req.device = { id: 'worker' };
        return next();
    }

    const { identityApiUrl, identityInternalKey, expectedModuleSlug, internalApiKey } = config.security;

    // Se as chaves do Identity não estiverem configuradas, usa o fallback.
    if (!identityApiUrl || !identityInternalKey) {
        if (!internalApiKey || internalKey !== internalApiKey) {
            logger.warn('[InternalAuth] Fallback estático falhou', { ip: req.ip, tenantId });
            return res.status(401).json({ error: 'Não autorizado', code: 'INVALID_INTERNAL_KEY' });
        }
        req.tenant = { id: tenantId };
        req.device = { id: 'worker' };
        return next();
    }

    const cacheKey = `${tenantId}:${internalKey}`;
    const cached = validationCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now()) {
        if (!cached.valid) {
            logger.warn('[InternalAuth] Bloqueio pelo cache dinâmico', { ip: req.ip, tenantId, reason: cached.reason });
            return res.status(403).json({ error: cached.reason || 'Módulo bloqueado ou chave inválida', code: 'MODULE_BLOCKED' });
        }
        req.tenant = { id: tenantId };
        req.device = { id: 'worker' };
        return next();
    }

    try {
        const response = await fetch(`${identityApiUrl}/internal/companies/${tenantId}/modules/${expectedModuleSlug}/validate-key`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Internal-Api-Key': identityInternalKey
            },
            body: JSON.stringify({ apiKey: internalKey }),
            signal: AbortSignal.timeout(3000)
        });

        if (response.status === 200) {
            const data = await response.json();
            if (data.valid) {
                validationCache.set(cacheKey, {
                    valid: true,
                    expiresAt: Date.now() + CACHE_TTL_MS,
                    staleUntil: Date.now() + (24 * 60 * 60 * 1000)
                });
                req.tenant = { id: tenantId };
                req.device = { id: 'worker' };
                return next();
            }
        }

        if (response.status === 403) {
            const data = await response.json().catch(() => ({}));
            const reason = data.reason || data.Reason || data.error || data.Error || 'Módulo bloqueado (HTTP 403).';
            logger.warn(`[InternalAuth] Resposta real do Identity:`, data);
            
            validationCache.set(cacheKey, { valid: false, reason, expiresAt: Date.now() + CACHE_TTL_MS });
            return res.status(403).json({ error: reason, code: 'MODULE_BLOCKED' });
        }

        throw new Error(`Identity API retornou status ${response.status}`);
        
    } catch (err) {
        logger.warn('[InternalAuth] Indisponibilidade temporária no Identity API.', { err: err.message, tenantId });

        // Stale-while-revalidate: se a chave já estava validada nas últimas 24h, mantém operação durante restart/deploy do Identity
        if (cached && cached.valid && cached.staleUntil && cached.staleUntil > Date.now()) {
            logger.info('[InternalAuth] Usando cache stale-while-revalidate válido durante restart do Identity', { tenantId });
            validationCache.set(cacheKey, {
                valid: true,
                expiresAt: Date.now() + (60 * 1000),
                staleUntil: cached.staleUntil
            });
            req.tenant = { id: tenantId };
            req.device = { id: 'worker' };
            return next();
        }
        
        if (internalApiKey && internalKey === internalApiKey) {
            req.tenant = { id: tenantId };
            req.device = { id: 'worker' };
            return next();
        }

        // Retorna 503 (transitório) em vez de 401 para não acionar circuit-breaker de módulo bloqueado no Worker
        return res.status(503).json({ error: 'Controle de licenças temporariamente indisponível', code: 'IDENTITY_API_UNAVAILABLE' });
    }
}

/**
 * Middleware para vincular o contexto do banco de dados (AsyncLocalStorage) exclusivo do Coliseu Dash.
 */
async function bindDbContext(req, res, next) {
    const dbType = 'main';

    // Parse timezone offset header (e.g. -180 for Brasilia, -240 for UTC-4)
    const tzOffsetHeader = req.headers['x-timezone-offset'];
    const tzOffset = tzOffsetHeader !== undefined ? parseInt(tzOffsetHeader, 10) : -180;

    let onlyNfSales = false;
    let hasChaveNfe = false;
    let hasFiscalProcesso9 = false;
    let cfopsFaturamento = null;
    if (req.tenant?.id) {
        const userKey = req.user?.email || req.user?.id || req.headers['x-user-key'] || null;
        const headerOnlyNf = req.headers['x-only-nf-sales'];
        let sessionOverride = null;
        if (headerOnlyNf === 'true' || headerOnlyNf === '1') {
            sessionOverride = true;
        } else if (headerOnlyNf === 'false' || headerOnlyNf === '0') {
            sessionOverride = false;
        }

        const settings = await getUserSettings(req.tenant.id, userKey, sessionOverride);
        // Proteção inteligente: só aplica filtro restritivo se o tenant já possuir NFs sincronizadas no banco
        onlyNfSales = Boolean(settings.somente_vendas_com_nf && settings.has_synced_nf);
        hasChaveNfe = Boolean(settings.has_chave_nfe);
        hasFiscalProcesso9 = Boolean(settings.has_fiscal_processo9);
        if (Array.isArray(settings.cfops_faturamento) && settings.cfops_faturamento.length > 0) {
            cfopsFaturamento = settings.cfops_faturamento;
        }
    }

    db.dbContext.run({ dbType, tzOffset, onlyNfSales, hasChaveNfe, hasFiscalProcesso9, cfopsFaturamento }, () => {
        next();
    });
}

module.exports = {
    requireWebJwt,
    requireInternalAuth,
    bindDbContext
};
