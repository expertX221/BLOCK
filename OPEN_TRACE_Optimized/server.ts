import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Interface, isAddress } from 'ethers';
import { OPEN_TRACE_DISTRIBUTION_ABI } from './src/lib/contractConfig.ts';
import {
  buildCanonicalManifest,
  calculateDeveloperScore,
  calculateDistribution,
  DEFAULT_SCORING_WEIGHTS,
  normalizeContributionLevel,
} from './src/lib/distributionEngine.ts';
import { isOpenTraceGeminiConfigured, registerIntelligenceRoutes } from './server/intelligenceRoutes.ts';
import type {
  AutoDistributionRecord,
  BlockchainTransactionRecord,
  DeveloperRecord,
  DistributionVersionRecord,
  OpenTraceState,
  OrganisationRecord,
  ProjectRecord,
} from './src/types.ts';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=()');
  next();
});
app.use(express.json({ limit: '10mb', strict: true }));

function createIpRateLimiter(maxRequests: number, windowMs: number) {
  const windows = new Map<string, { startedAt: number; count: number }>();
  let callsSinceCleanup = 0;
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = windows.get(key);
    if (!entry || now - entry.startedAt >= windowMs) {
      entry = { startedAt: now, count: 0 };
      windows.set(key, entry);
    }
    entry.count += 1;
    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, maxRequests - entry.count)));
    if (entry.count > maxRequests) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - entry.startedAt)) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ error: 'Too many requests. Please wait before trying again.' });
      return;
    }
    callsSinceCleanup += 1;
    if (callsSinceCleanup >= 250) {
      callsSinceCleanup = 0;
      for (const [ip, bucket] of windows) {
        if (now - bucket.startedAt >= windowMs * 2) windows.delete(ip);
      }
    }
    next();
  };
}

app.use('/api', createIpRateLimiter(180, 60_000));
app.use('/api/ai', createIpRateLimiter(10, 60_000));
app.use('/api/voice/transcribe', createIpRateLimiter(8, 60_000));

const configuredPort = Number(process.env.PORT || 3000);
const PORT = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65_535 ? configuredPort : 3000;
const DATA_DIR = path.resolve(process.cwd(), '.data');
const DB_FILE = path.resolve(DATA_DIR, 'opentrace-db.json');
const SEPOLIA_RPC_URL = process.env.SEPOLIA_RPC_URL?.trim() || 'https://ethereum-sepolia-rpc.publicnode.com';
const SUPABASE_URL = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '') || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
const SUPABASE_STATE_TABLE = process.env.SUPABASE_STATE_TABLE?.trim() || 'open_trace_app_state';
const SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);

const distributionEventInterface = new Interface([
  ...OPEN_TRACE_DISTRIBUTION_ABI,
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);

function createEmptyState(): OpenTraceState {
  return {
    project: null,
    organisations: [],
    developers: [],
    distributions: [],
    autoDistributions: [],
    transactions: [],
    conversations: [],
    moneyTrailInvestigations: [],
    dependencyInvestigations: [],
    whatIfScenarios: [],
    settings: {
      distributionContractAddress:
        process.env.SEPOLIA_DISTRIBUTION_CONTRACT_ADDRESS || process.env.SEPOLIA_DISTRIBUTION_CONTRACT || '',
      defaultTokenAddress:
        process.env.SEPOLIA_TEST_TOKEN_CONTRACT_ADDRESS || process.env.SEPOLIA_TEST_TOKEN_CONTRACT || '',
    },
  };
}

function normalizeState(parsed: Partial<OpenTraceState> | null | undefined): OpenTraceState {
  const empty = createEmptyState();
  const value = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    ...empty,
    ...value,
    project: value.project && typeof value.project === 'object' ? value.project : null,
    organisations: Array.isArray(value.organisations) ? value.organisations : [],
    developers: Array.isArray(value.developers) ? value.developers : [],
    distributions: Array.isArray(value.distributions) ? value.distributions : [],
    autoDistributions: Array.isArray(value.autoDistributions) ? value.autoDistributions : [],
    transactions: Array.isArray(value.transactions) ? value.transactions : [],
    conversations: Array.isArray(value.conversations) ? value.conversations : [],
    moneyTrailInvestigations: Array.isArray(value.moneyTrailInvestigations) ? value.moneyTrailInvestigations : [],
    dependencyInvestigations: Array.isArray(value.dependencyInvestigations) ? value.dependencyInvestigations : [],
    whatIfScenarios: Array.isArray(value.whatIfScenarios) ? value.whatIfScenarios : [],
    settings: {
      ...empty.settings,
      ...(value.settings || {}),
    },
  };
}

let cachedState: OpenTraceState = createEmptyState();
let supabaseWriteQueue: Promise<void> = Promise.resolve();
const storageStatus: {
  driver: 'supabase' | 'local-json';
  configured: boolean;
  connected: boolean;
  lastPersistedAt: string | null;
  warning: string | null;
} = {
  driver: 'local-json',
  configured: SUPABASE_CONFIGURED,
  connected: false,
  lastPersistedAt: null,
  warning: null,
};

function loadLocalState(): OpenTraceState {
  try {
    if (!fs.existsSync(DB_FILE)) return createEmptyState();
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    return normalizeState(JSON.parse(raw) as Partial<OpenTraceState>);
  } catch (error) {
    // Preserve a corrupt file for diagnosis instead of silently pretending that the app is empty.
    try {
      if (fs.existsSync(DB_FILE)) {
        const backupPath = `${DB_FILE}.corrupt-${Date.now()}`;
        fs.renameSync(DB_FILE, backupPath);
        console.error(`[storage] Invalid local state was preserved at ${backupPath}.`);
      }
    } catch (backupError) {
      console.error('[storage] Could not preserve the unreadable local state file:', backupError);
    }
    console.error('[storage] Failed to load local state; starting with an empty state:', error);
    storageStatus.warning = 'Local state file could not be read. A backup was preserved when possible.';
    return createEmptyState();
  }
}

function getSupabaseStateEndpoint(): string {
  if (!SUPABASE_CONFIGURED) return '';
  return `${SUPABASE_URL}/rest/v1/${encodeURIComponent(SUPABASE_STATE_TABLE)}`;
}

function supabaseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function persistSupabaseSnapshot(snapshot: OpenTraceState): Promise<void> {
  if (!SUPABASE_CONFIGURED) return;
  const response = await fetch(`${getSupabaseStateEndpoint()}?on_conflict=id`, {
    method: 'POST',
    headers: supabaseHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({
      id: 'singleton',
      state: snapshot,
      updated_at: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Supabase state save failed (${response.status}): ${detail}`);
  }
  storageStatus.driver = 'supabase';
  storageStatus.connected = true;
  storageStatus.lastPersistedAt = new Date().toISOString();
  storageStatus.warning = null;
}

async function initializeStorage(): Promise<void> {
  cachedState = loadLocalState();
  if (!SUPABASE_CONFIGURED) {
    storageStatus.driver = 'local-json';
    storageStatus.connected = false;
    storageStatus.warning = 'Supabase is not configured; local JSON storage may be ephemeral on hosted platforms.';
    return;
  }

  try {
    const response = await fetch(`${getSupabaseStateEndpoint()}?id=eq.singleton&select=state`, {
      method: 'GET',
      headers: supabaseHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`Supabase state load failed (${response.status}): ${detail}`);
    }
    const rows = (await response.json()) as Array<{ state?: Partial<OpenTraceState> }>;
    if (Array.isArray(rows) && rows.length > 0 && rows[0]?.state) {
      cachedState = normalizeState(rows[0].state);
      storageStatus.driver = 'supabase';
      storageStatus.connected = true;
      storageStatus.lastPersistedAt = new Date().toISOString();
      storageStatus.warning = null;
      // Keep the local snapshot useful as a fallback for transient Supabase outages.
      writeLocalSnapshot(cachedState);
      console.log('[storage] Loaded OPEN TRACE state from Supabase.');
      return;
    }

    // First run: seed the empty/new local state into the Supabase singleton row.
    await persistSupabaseSnapshot(cachedState);
    storageStatus.driver = 'supabase';
    storageStatus.connected = true;
    console.log('[storage] Initialized the Supabase state record.');
  } catch (error) {
    storageStatus.driver = 'local-json';
    storageStatus.connected = false;
    storageStatus.warning = error instanceof Error ? error.message.slice(0, 220) : 'Supabase is unavailable.';
    console.error('[storage] Supabase unavailable; using local JSON fallback:', error);
  }
}

function writeLocalSnapshot(state: OpenTraceState): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const safePath = path.resolve(DB_FILE);
  if (!safePath.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid storage path.');
  }
  const tempPath = `${safePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, safePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Preserve the original write error.
    }
    throw error;
  }
}

function loadState(): OpenTraceState {
  return structuredClone(cachedState);
}

function saveState(state: OpenTraceState): void {
  cachedState = normalizeState(state);
  writeLocalSnapshot(cachedState);

  if (SUPABASE_CONFIGURED) {
    const snapshot = structuredClone(cachedState);
    // Serialize remote writes so a slower older request cannot overwrite a newer snapshot.
    supabaseWriteQueue = supabaseWriteQueue
      .then(() => persistSupabaseSnapshot(snapshot))
      .catch((error) => {
        storageStatus.driver = 'local-json';
        storageStatus.connected = false;
        storageStatus.warning = error instanceof Error ? error.message.slice(0, 220) : 'Supabase state persistence failed.';
        console.error('[storage] Supabase persistence failed:', error);
      });
  }
}

function buildStateResponse(state: OpenTraceState) {
  const calculation = state.project
    ? calculateDistribution(state.project, state.organisations, state.developers)
    : null;
  return {
    state,
    calculation: calculation
      ? {
          ...calculation,
          distributableAccountingMinor: calculation.distributableAccountingMinor.toString(),
          distributableTokenMinor: calculation.distributableTokenMinor.toString(),
        }
      : null,
  };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    supabaseConfigured: storageStatus.configured,
    storage: { ...storageStatus },
    accessControlEnabled: APP_ACCESS_CONTROL_ENABLED,
    geminiConfigured: isOpenTraceGeminiConfigured(),
    geminiKeySource: 'OPEN_TRACE_GEMINI_API_KEY',
    elevenLabsConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
    network: 'sepolia',
    chainId: 11155111,
    timestamp: new Date().toISOString(),
  });
});

const ACCESS_USERNAME = process.env.APP_ACCESS_USERNAME?.trim() || '';
const ACCESS_PASSWORD = process.env.APP_ACCESS_PASSWORD || '';
const APP_ACCESS_CONTROL_ENABLED = Boolean(ACCESS_USERNAME && ACCESS_PASSWORD);

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

// Optional single-workspace protection. Configure APP_ACCESS_USERNAME/PASSWORD on Render
// to prevent anonymous visitors from reading project records or modifying the shared state.
app.use('/api', (req, res, next) => {
  if (!APP_ACCESS_CONTROL_ENABLED) return next();
  const header = req.headers.authorization || '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (match) {
    try {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator >= 0) {
        const username = decoded.slice(0, separator);
        const password = decoded.slice(separator + 1);
        if (constantTimeEqual(username, ACCESS_USERNAME) && constantTimeEqual(password, ACCESS_PASSWORD)) {
          return next();
        }
      }
    } catch {
      // Fall through to the standard challenge.
    }
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="OPEN TRACE", charset="UTF-8"');
  res.status(401).json({ error: 'Authentication required to access OPEN TRACE project data.' });
});

app.get('/api/state', (_req, res) => {
  const state = loadState();
  res.json(buildStateResponse(state));
});

registerIntelligenceRoutes(app, { loadState, saveState, buildStateResponse });

// Create or update project cleanly (only name, description, totalFundingMinor, fundingOrganisation required)
app.post('/api/project', (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const fundingOrganisation = String(body.fundingOrganisation || '').trim();
  const accountingCurrency = String(body.accountingCurrency || 'INR').toUpperCase();

  if (!name || !description || !fundingOrganisation) {
    res.status(400).json({ error: 'Project name, description, and funding source are required.' });
    return;
  }
  if (name.length > 160 || description.length > 10_000 || fundingOrganisation.length > 160) {
    res.status(400).json({ error: 'Project name and funding source must be 160 characters or fewer; description must be 10,000 characters or fewer.' });
    return;
  }
  if (!['INR', 'USD', 'EUR'].includes(accountingCurrency)) {
    res.status(400).json({ error: 'Unsupported accounting currency.' });
    return;
  }

  const fundingMinorInput = String(body.totalFundingMinor || '0');
  if (!/^\d{1,40}$/.test(fundingMinorInput)) {
    res.status(400).json({ error: 'Funding amount must be a positive integer in minor units.' });
    return;
  }
  let totalMinor: bigint;
  try {
    totalMinor = BigInt(fundingMinorInput);
  } catch {
    res.status(400).json({ error: 'Invalid numeric funding amount.' });
    return;
  }
  if (totalMinor <= 0n) {
    res.status(400).json({ error: 'Total funding amount must be greater than zero.' });
    return;
  }

  const state = loadState();
  const existing = state.project;
  const settlementMode = body.settlementMode ?? existing?.settlementMode ?? 'ERC20_SEPOLIA';
  if (!['OFFCHAIN_ACCOUNTING', 'ERC20_SEPOLIA'].includes(settlementMode)) {
    res.status(400).json({ error: 'Unsupported settlement mode.' });
    return;
  }
  const settlementTokenSymbol = String(body.settlementTokenSymbol || existing?.settlementTokenSymbol || 'OTINR')
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9_-]{1,12}$/.test(settlementTokenSymbol)) {
    res.status(400).json({ error: 'Settlement token symbol must contain 1–12 letters, numbers, underscores or hyphens.' });
    return;
  }
  const settlementTokenAddress = String(
    body.settlementTokenAddress ?? existing?.settlementTokenAddress ?? state.settings.defaultTokenAddress ?? ''
  ).trim();
  const settlementTokenDecimals = Number(body.settlementTokenDecimals ?? existing?.settlementTokenDecimals ?? 18);
  const exchangeRate = Number(body.exchangeRate ?? existing?.exchangeRate ?? 1);

  if (settlementTokenAddress && !isAddress(settlementTokenAddress)) {
    res.status(400).json({ error: 'Settlement token contract address is not a valid 0x address.' });
    return;
  }
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0 || exchangeRate > 1_000_000) {
    res.status(400).json({ error: 'Exchange rate must be greater than zero and no more than 1,000,000.' });
    return;
  }
  if (!Number.isInteger(settlementTokenDecimals) || settlementTokenDecimals < 0 || settlementTokenDecimals > 36) {
    res.status(400).json({ error: 'Settlement token decimals must be an integer between 0 and 36.' });
    return;
  }
  const plannedOrganisationCount = Number(body.plannedOrganisationCount ?? existing?.plannedOrganisationCount ?? 0);
  if (!Number.isSafeInteger(plannedOrganisationCount) || plannedOrganisationCount < 0 || plannedOrganisationCount > 250) {
    res.status(400).json({ error: 'Planned organisation count must be a whole number between 0 and 250.' });
    return;
  }

  const now = new Date().toISOString();
  const project: ProjectRecord = {
    id: existing?.id || crypto.randomUUID(),
    name,
    description,
    fundingOrganisation,
    accountingCurrency: accountingCurrency as ProjectRecord['accountingCurrency'],
    totalFundingMinor: totalMinor.toString(),
    settlementMode,
    settlementTokenSymbol,
    settlementTokenAddress,
    settlementTokenDecimals,
    exchangeRate,
    plannedOrganisationCount,
    scoringWeights: existing?.scoringWeights || { ...DEFAULT_SCORING_WEIGHTS },
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  state.project = project;
  saveState(state);
  res.json(buildStateResponse(state));
});

app.post('/api/project/reset', (_req, res) => {
  const fresh = createEmptyState();
  saveState(fresh);
  res.json(buildStateResponse(fresh));
});

// Add or edit a single organisation
app.post('/api/organisations', (req, res) => {
  const state = loadState();
  if (!state.project) {
    res.status(404).json({ error: 'Create a project before adding organisations.' });
    return;
  }

  const body = req.body || {};
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const plannedDeveloperCount = Number(body.plannedDeveloperCount ?? 0);

  if (!name) {
    res.status(400).json({ error: 'Organisation name is required.' });
    return;
  }
  if (name.length > 160 || description.length > 5000 || !Number.isSafeInteger(plannedDeveloperCount) || plannedDeveloperCount < 0 || plannedDeveloperCount > 10_000) {
    res.status(400).json({ error: 'Organisation name/description is too long or developer count is invalid (0–10,000).'});
    return;
  }

  const dup = state.organisations.find(
    (o) => o.name.toLowerCase() === name.toLowerCase() && o.id !== body.id
  );
  if (dup) {
    res.status(400).json({ error: `Organisation "${name}" already exists.` });
    return;
  }

  const now = new Date().toISOString();
  const existing = state.organisations.find((o) => o.id === body.id);
  const org: OrganisationRecord = {
    id: existing?.id || crypto.randomUUID(),
    projectId: state.project.id,
    name,
    description,
    plannedDeveloperCount,
    createdAt: existing?.createdAt || now,
  };

  if (existing) {
    state.organisations = state.organisations.map((o) => (o.id === org.id ? org : o));
  } else {
    state.organisations.push(org);
  }
  state.project.plannedOrganisationCount = Math.max(state.project.plannedOrganisationCount, state.organisations.length);
  state.project.updatedAt = now;

  saveState(state);
  res.json(buildStateResponse(state));
});

// Batch save organisations (used when setting number of participating organisations)
app.post('/api/organisations/batch', (req, res) => {
  const state = loadState();
  if (!state.project) {
    res.status(404).json({ error: 'Create a project before adding organisations.' });
    return;
  }

  const { plannedOrganisationCount, organisations } = req.body || {};
  if (!Array.isArray(organisations) || organisations.length === 0 || organisations.length > 250) {
    res.status(400).json({ error: 'Add between 1 and 250 participating organisations.' });
    return;
  }

  const normalizedOrgs: OrganisationRecord[] = [];
  const seenNames = new Set<string>();
  const now = new Date().toISOString();

  for (const rawOrg of organisations) {
    if (!rawOrg || typeof rawOrg !== 'object' || Array.isArray(rawOrg)) {
      res.status(400).json({ error: 'Each organisation entry must be an object.' });
      return;
    }
    const name = String(rawOrg.name || '').trim();
    if (!name) {
      res.status(400).json({ error: 'Every organisation must have a name.' });
      return;
    }
    if (seenNames.has(name.toLowerCase())) {
      res.status(400).json({ error: `Duplicate organisation name: ${name}` });
      return;
    }
    seenNames.add(name.toLowerCase());

    const devCount = Number(rawOrg.plannedDeveloperCount ?? 0);
    const description = String(rawOrg.description || '').trim();
    if (name.length > 160 || description.length > 5000 || !Number.isSafeInteger(devCount) || devCount < 0 || devCount > 10_000) {
      res.status(400).json({ error: `Invalid organisation details or developer count for ${name}.` });
      return;
    }
    const existing = state.organisations.find((o) => o.id === rawOrg.id);
    normalizedOrgs.push({
      id: existing?.id || String(rawOrg.id || crypto.randomUUID()),
      projectId: state.project.id,
      name,
      description,
      plannedDeveloperCount: devCount,
      createdAt: existing?.createdAt || now,
    });
  }

  const validIds = new Set(normalizedOrgs.map((o) => o.id));
  state.organisations = normalizedOrgs;
  state.developers = state.developers.filter((d) => validIds.has(d.organisationId));
  const requestedCount = Number(plannedOrganisationCount ?? normalizedOrgs.length);
  state.project.plannedOrganisationCount = Number.isSafeInteger(requestedCount) && requestedCount >= 0 && requestedCount <= 250
    ? Math.max(normalizedOrgs.length, requestedCount)
    : normalizedOrgs.length;
  state.project.updatedAt = now;

  saveState(state);
  res.json(buildStateResponse(state));
});

app.delete('/api/organisations/:id', (req, res) => {
  const state = loadState();
  const orgId = req.params.id;
  if (!state.organisations.some((o) => o.id === orgId)) {
    res.status(404).json({ error: 'Organisation not found.' });
    return;
  }
  state.organisations = state.organisations.filter((o) => o.id !== orgId);
  state.developers = state.developers.filter((d) => d.organisationId !== orgId);
  if (state.project) {
    state.project.plannedOrganisationCount = state.organisations.length;
    state.project.updatedAt = new Date().toISOString();
  }
  saveState(state);
  res.json(buildStateResponse(state));
});

// Add or edit developer with contribution scores directly
app.post('/api/developers', (req, res) => {
  const state = loadState();
  if (!state.project) {
    res.status(404).json({ error: 'Create a project first.' });
    return;
  }
  const body = req.body || {};
  const organisationId = String(body.organisationId || '');
  if (!state.organisations.some((o) => o.id === organisationId)) {
    res.status(400).json({ error: 'Select a valid participating organisation.' });
    return;
  }

  const fullName = String(body.fullName || '').trim();
  const workDescription = String(body.workDescription || '').trim();
  const walletAddress = String(body.walletAddress || '').trim();
  const workQuantity = Number(body.workQuantity ?? 0);
  const quality = Number(body.quality ?? 0);
  const technicalImpact = Number(body.technicalImpact ?? 0);

  if (!fullName || !workDescription) {
    res.status(400).json({ error: 'Developer name and work description are required.' });
    return;
  }
  if (fullName.length > 160 || workDescription.length > 10_000 || walletAddress.length > 128) {
    res.status(400).json({ error: 'Developer name, work description or wallet address exceeds the allowed length.' });
    return;
  }
  if (walletAddress && !isAddress(walletAddress)) {
    res.status(400).json({ error: 'Wallet address must be a valid EVM 0x address.' });
    return;
  }

  let contributionScore: number;
  try {
    contributionScore = calculateDeveloperScore(
      { workQuantity, quality, technicalImpact },
      state.project.scoringWeights
    );
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Scores must be between 0 and 100.' });
    return;
  }

  const role = body.role !== undefined ? String(body.role || '').trim() : undefined;
  const reviewerNotes = body.reviewerNotes !== undefined ? String(body.reviewerNotes || '').trim() : undefined;
  if ((role?.length || 0) > 160 || (reviewerNotes?.length || 0) > 5000) {
    res.status(400).json({ error: 'Developer role must be 160 characters or fewer and reviewer notes 5,000 characters or fewer.' });
    return;
  }
  const rawHours = body.workHours;
  const parsedHours =
    rawHours !== undefined && rawHours !== null && rawHours !== ''
      ? Number(rawHours)
      : undefined;
  if (parsedHours !== undefined && (!Number.isFinite(parsedHours) || parsedHours < 0 || parsedHours > 100_000)) {
    res.status(400).json({ error: 'Work hours must be a number between 0 and 100,000.' });
    return;
  }

  const now = new Date().toISOString();
  const existing = state.developers.find((d) => d.id === body.id);
  const dev: DeveloperRecord = {
    id: existing?.id || crypto.randomUUID(),
    projectId: state.project.id,
    organisationId,
    fullName,
    workDescription,
    contributionLevel: normalizeContributionLevel(body.contributionLevel),
    workQuantity,
    quality,
    technicalImpact,
    contributionScore,
    walletAddress,
    role: role !== undefined ? role : existing?.role,
    workHours: parsedHours !== undefined && Number.isFinite(parsedHours) ? parsedHours : existing?.workHours ?? null,
    reviewerNotes: reviewerNotes !== undefined ? reviewerNotes : existing?.reviewerNotes,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  if (existing) {
    state.developers = state.developers.map((d) => (d.id === dev.id ? dev : d));
  } else {
    state.developers.push(dev);
  }

  saveState(state);
  res.json(buildStateResponse(state));
});

app.delete('/api/developers/:id', (req, res) => {
  const state = loadState();
  const devId = req.params.id;
  if (!state.developers.some((d) => d.id === devId)) {
    res.status(404).json({ error: 'Developer not found.' });
    return;
  }
  state.developers = state.developers.filter((d) => d.id !== devId);
  saveState(state);
  res.json(buildStateResponse(state));
});

// Auto Distribute Funds (Completely independent of MetaMask/blockchain, preserves history)
app.post('/api/auto-distributions', (_req, res) => {
  const state = loadState();
  if (!state.project) {
    res.status(404).json({ error: 'Create a project first before running Auto Distribute Funds.' });
    return;
  }
  if (state.organisations.length === 0 || state.developers.length === 0) {
    res.status(400).json({ error: 'Add at least one participating organisation and developer with contribution scores.' });
    return;
  }

  const calc = calculateDistribution(state.project, state.organisations, state.developers);
  if (calc.totalScore <= 0) {
    res.status(400).json({ error: 'Total developer contribution score must be greater than zero.' });
    return;
  }

  const totalFundingMinor = BigInt(state.project.totalFundingMinor || '0');
  const totalAllocatedMinor = calc.developerAllocations.reduce(
    (sum, d) => sum + BigInt(d.allocationAccountingMinor),
    0n
  );
  const remainingBalanceMinor =
    totalFundingMinor > totalAllocatedMinor ? totalFundingMinor - totalAllocatedMinor : 0n;

  const record: AutoDistributionRecord = {
    distributionId: crypto.randomUUID(),
    projectId: state.project.id,
    projectName: state.project.name,
    accountingCurrency: state.project.accountingCurrency,
    totalFundingMinor: totalFundingMinor.toString(),
    totalAllocatedMinor: totalAllocatedMinor.toString(),
    remainingBalanceMinor: remainingBalanceMinor.toString(),
    totalContributionScore: calc.totalScore,
    allocationStatus: 'ALLOCATED (NOT YET PAID ON-CHAIN)',
    organisationAllocations: calc.organisationAllocations,
    developerAllocations: calc.developerAllocations.map((d) => ({
      developerId: d.developerId,
      developerName: d.fullName,
      organisationId: d.organisationId,
      organisationName: d.organisationName,
      contributionLevel: d.contributionLevel,
      contributionScore: d.contributionScore,
      sharePercentage: d.sharePercentage,
      allocatedAmountMinor: d.allocationAccountingMinor,
    })),
    createdAt: new Date().toISOString(),
  };

  state.autoDistributions.unshift(record);
  saveState(state);
  res.json({ autoDistribution: record, ...buildStateResponse(state) });
});

// Prepare on-chain distribution batch automatically directly before MetaMask settlement
app.post('/api/distributions/prepare', (req, res) => {
  const state = loadState();
  if (!state.project) {
    res.status(404).json({ error: 'Create a project first.' });
    return;
  }
  if (state.project.settlementMode !== 'ERC20_SEPOLIA') {
    res.status(400).json({ error: 'Switch the project settlement mode to ERC20 Sepolia before preparing an on-chain distribution.' });
    return;
  }
  const calc = calculateDistribution(state.project, state.organisations, state.developers);
  if (calc.totalScore <= 0 || calc.payableCount === 0) {
    res.status(400).json({ error: 'Add at least one developer with a positive contribution score, a valid wallet and a positive token allocation.' });
    return;
  }
  if (calc.invalidWalletCount > 0) {
    res.status(400).json({ error: `${calc.invalidWalletCount} payable developer(s) have an invalid or missing wallet address. Fix them before preparing the distribution.` });
    return;
  }
  if (calc.duplicateWalletCount > 0) {
    res.status(400).json({ error: `${calc.duplicateWalletCount} duplicate payable wallet address(es) were found. Each developer payout must have a unique recipient wallet.` });
    return;
  }

  const contractAddress = String(req.body?.contractAddress || state.settings.distributionContractAddress || '').trim();
  const tokenAddress = String(req.body?.tokenAddress || state.project.settlementTokenAddress || state.settings.defaultTokenAddress || '').trim();

  if (!isAddress(contractAddress) || !isAddress(tokenAddress)) {
    res.status(400).json({
      error: 'Blockchain distribution is not configured. Enter valid Sepolia Distribution Contract and ERC-20 Token addresses first.',
    });
    return;
  }

  state.project.settlementTokenAddress = tokenAddress;
  const nextVersion = state.distributions.length + 1;
  const createdAt = new Date().toISOString();
  let prepared: ReturnType<typeof buildCanonicalManifest>;
  try {
    prepared = buildCanonicalManifest(state.project, nextVersion, calc, createdAt);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Unable to prepare a valid distribution manifest.' });
    return;
  }
  const { manifest, manifestHash, onchainDistributionId } = prepared;

  const versionRecord: DistributionVersionRecord = {
    id: crypto.randomUUID(),
    projectId: state.project.id,
    version: nextVersion,
    onchainDistributionId,
    manifest,
    manifestHash,
    status: 'PREPARED',
    contractAddress,
    createdAt,
    organisationAllocations: calc.organisationAllocations,
    developerAllocations: calc.developerAllocations,
    fundedTokenMinor: '0',
  };

  state.distributions.unshift(versionRecord);
  saveState(state);
  res.json({ distribution: versionRecord, ...buildStateResponse(state) });
});

interface SepoliaReceiptLog {
  address: string;
  topics: string[];
  data: string;
}

interface SepoliaReceipt {
  transactionHash?: string;
  status?: string;
  blockNumber?: string;
  from?: string;
  to?: string | null;
  logs?: SepoliaReceiptLog[];
}

interface SepoliaReceiptLookup {
  found: boolean;
  confirmed: boolean;
  failed: boolean;
  blockNumber: number | null;
  fromAddress: string;
  toAddress: string;
  logs: SepoliaReceiptLog[];
}

async function fetchSepoliaReceipt(txHash: string): Promise<SepoliaReceiptLookup> {
  const empty: SepoliaReceiptLookup = {
    found: false,
    confirmed: false,
    failed: false,
    blockNumber: null,
    fromAddress: '',
    toAddress: '',
    logs: [],
  };
  try {
    const rpcRes = await fetch(SEPOLIA_RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!rpcRes.ok) return empty;
    const json = (await rpcRes.json()) as { result?: SepoliaReceipt | null; error?: { message?: string } };
    if (json.error || !json.result) return empty;
    const receipt = json.result;
    if (!receipt.transactionHash || receipt.transactionHash.toLowerCase() !== txHash.toLowerCase()) return empty;
    const blockNumber = receipt.blockNumber ? Number.parseInt(receipt.blockNumber, 16) : null;
    return {
      found: true,
      confirmed: receipt.status === '0x1',
      failed: receipt.status === '0x0',
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : null,
      fromAddress: String(receipt.from || ''),
      toAddress: String(receipt.to || ''),
      logs: Array.isArray(receipt.logs) ? receipt.logs : [],
    };
  } catch (error) {
    console.warn('[blockchain] Sepolia receipt lookup failed:', error instanceof Error ? error.message : error);
    return empty;
  }
}

interface VerifiedTransactionEvidence {
  valid: boolean;
  message: string | null;
  developerIds: string[];
  amountMinor: string | null;
}

function normalizeAddress(value: string): string {
  return String(value || '').trim().toLowerCase();
}

function parseReceiptEvents(receipt: SepoliaReceiptLookup, expectedAddress: string) {
  const expected = normalizeAddress(expectedAddress);
  const events: Array<{ name: string; args: readonly unknown[] }> = [];
  for (const log of receipt.logs) {
    if (normalizeAddress(log.address) !== expected) continue;
    try {
      const parsed = distributionEventInterface.parseLog({ topics: log.topics, data: log.data });
      if (parsed) events.push({ name: parsed.name, args: Array.from(parsed.args) });
    } catch {
      // Ignore unrelated logs; only known contract events can verify a state transition.
    }
  }
  return events;
}

function verifyTransactionEvidence(
  txType: BlockchainTransactionRecord['txType'],
  dist: DistributionVersionRecord,
  receipt: SepoliaReceiptLookup
): VerifiedTransactionEvidence {
  const invalid = (message: string): VerifiedTransactionEvidence => ({
    valid: false,
    message,
    developerIds: [],
    amountMinor: null,
  });

  if (!receipt.found || !receipt.confirmed) return invalid('Transaction receipt is not confirmed on Sepolia.');
  if (!isAddress(receipt.fromAddress)) return invalid('Receipt does not contain a valid sender address.');

  const distributionId = dist.onchainDistributionId.toLowerCase();
  const contractAddress = normalizeAddress(dist.contractAddress);
  const tokenAddress = normalizeAddress(dist.manifest.tokenAddress);
  const sender = normalizeAddress(receipt.fromAddress);
  const expectedTotal = BigInt(dist.manifest.totalTokenMinor || '0');

  if (txType === 'ERC20_APPROVE') {
    if (normalizeAddress(receipt.toAddress) !== tokenAddress) {
      return invalid('Approval transaction did not target the distribution token contract.');
    }
    const approvals = parseReceiptEvents(receipt, tokenAddress).filter((event) => event.name === 'Approval');
    const validApproval = approvals.some((event) =>
      normalizeAddress(String(event.args[0])) === sender &&
      normalizeAddress(String(event.args[1])) === contractAddress &&
      BigInt(String(event.args[2])) >= expectedTotal
    );
    return validApproval
      ? { valid: true, message: null, developerIds: [], amountMinor: expectedTotal.toString() }
      : invalid('Token contract did not emit the expected Approval event for this escrow and amount.');
  }

  if (normalizeAddress(receipt.toAddress) !== contractAddress) {
    return invalid('Transaction did not target the configured OPEN TRACE distribution contract.');
  }

  const events = parseReceiptEvents(receipt, contractAddress);

  if (txType === 'CREATE_DISTRIBUTION') {
    const event = events.find((entry) => entry.name === 'DistributionCreated' &&
      String(entry.args[0]).toLowerCase() === distributionId &&
      String(entry.args[1]).toLowerCase() === dist.manifestHash.toLowerCase() &&
      normalizeAddress(String(entry.args[2])) === sender &&
      normalizeAddress(String(entry.args[3])) === tokenAddress &&
      BigInt(String(entry.args[4])) === expectedTotal &&
      BigInt(String(entry.args[5])) === BigInt(dist.version));
    return event
      ? { valid: true, message: null, developerIds: [], amountMinor: null }
      : invalid('Receipt is confirmed, but it does not contain the matching DistributionCreated event and manifest.');
  }

  if (txType === 'FUND_ESCROW') {
    const fundingEvents = events.filter((entry) =>
      entry.name === 'DistributionFunded' &&
      String(entry.args[0]).toLowerCase() === distributionId &&
      normalizeAddress(String(entry.args[1])) === sender &&
      BigInt(String(entry.args[2])) > 0n
    );
    const totalFunded = fundingEvents.reduce((sum, entry) => sum + BigInt(String(entry.args[2])), 0n);
    return totalFunded > 0n
      ? { valid: true, message: null, developerIds: [], amountMinor: totalFunded.toString() }
      : invalid('No matching DistributionFunded event was found in this transaction.');
  }

  if (txType === 'APPROVE_DISTRIBUTION') {
    const event = events.find((entry) => entry.name === 'DistributionApproved' &&
      String(entry.args[0]).toLowerCase() === distributionId &&
      String(entry.args[1]).toLowerCase() === dist.manifestHash.toLowerCase() &&
      normalizeAddress(String(entry.args[2])) === sender);
    return event
      ? { valid: true, message: null, developerIds: [], amountMinor: null }
      : invalid('No matching DistributionApproved event was found for this manifest.');
  }

  if (txType === 'EXECUTE_PAYOUT') {
    const expectedByWallet = new Map(
      dist.developerAllocations
        .filter((line) => BigInt(line.allocationTokenMinor) > 0n && isAddress(line.walletAddress))
        .map((line) => [normalizeAddress(line.walletAddress), line])
    );
    const paidEvents = events.filter((entry) =>
      entry.name === 'RecipientPaid' && String(entry.args[0]).toLowerCase() === distributionId
    );
    if (paidEvents.length === 0) return invalid('No matching RecipientPaid events were found for this distribution.');

    const seenWallets = new Set<string>();
    const developerIds: string[] = [];
    for (const event of paidEvents) {
      const wallet = normalizeAddress(String(event.args[1]));
      const amount = BigInt(String(event.args[2]));
      const expected = expectedByWallet.get(wallet);
      if (!expected || seenWallets.has(wallet) || amount !== BigInt(expected.allocationTokenMinor)) {
        return invalid('Payout events do not exactly match the saved recipient wallets and token allocations.');
      }
      seenWallets.add(wallet);
      developerIds.push(expected.developerId);
    }
    return { valid: true, message: null, developerIds, amountMinor: null };
  }

  if (txType === 'REFUND') {
    const refundEvents = events.filter((entry) =>
      entry.name === 'UnusedFundsRefunded' &&
      String(entry.args[0]).toLowerCase() === distributionId &&
      isAddress(String(entry.args[1])) &&
      BigInt(String(entry.args[2])) > 0n
    );
    const refunded = refundEvents.reduce((sum, entry) => sum + BigInt(String(entry.args[2])), 0n);
    return refunded > 0n
      ? { valid: true, message: null, developerIds: [], amountMinor: refunded.toString() }
      : invalid('No matching UnusedFundsRefunded event was found for the organiser.');
  }

  return invalid('Unsupported transaction type.');
}

app.post('/api/transactions/record', async (req, res) => {
  const state = loadState();
  const { distributionVersionId, txType, txHash } = req.body || {};
  const allowedTypes: BlockchainTransactionRecord['txType'][] = [
    'CREATE_DISTRIBUTION', 'ERC20_APPROVE', 'FUND_ESCROW', 'APPROVE_DISTRIBUTION', 'EXECUTE_PAYOUT', 'REFUND',
  ];

  if (!distributionVersionId || !allowedTypes.includes(txType)) {
    res.status(400).json({ error: 'A valid distributionVersionId and transaction type are required.' });
    return;
  }
  if (!/^0x[a-fA-F0-9]{64}$/.test(String(txHash || ''))) {
    res.status(400).json({ error: 'Invalid transaction hash format.' });
    return;
  }

  const existingTx = state.transactions.find((transaction) => transaction.txHash.toLowerCase() === String(txHash).toLowerCase());
  if (existingTx) {
    res.json({ transaction: existingTx, ...buildStateResponse(state) });
    return;
  }

  const dist = state.distributions.find((d) => d.id === distributionVersionId);
  if (!dist) {
    res.status(404).json({ error: 'Distribution record not found.' });
    return;
  }

  const receipt = await fetchSepoliaReceipt(String(txHash));
  const now = new Date().toISOString();
  const evidence = receipt.confirmed
    ? verifyTransactionEvidence(txType, dist, receipt)
    : null;
  const status: BlockchainTransactionRecord['status'] = !receipt.found || (!receipt.confirmed && !receipt.failed)
    ? 'PENDING'
    : receipt.failed
      ? 'FAILED'
      : evidence?.valid
        ? 'CONFIRMED'
        : 'FAILED';

  const txRecord: BlockchainTransactionRecord = {
    id: crypto.randomUUID(),
    distributionVersionId,
    txType,
    txHash: String(txHash),
    network: 'sepolia',
    chainId: 11155111,
    fromAddress: receipt.fromAddress,
    toAddress: receipt.toAddress,
    developerIds: evidence?.valid ? evidence.developerIds : [],
    amountMinor: evidence?.valid ? evidence.amountMinor || undefined : undefined,
    status,
    blockNumber: receipt.blockNumber,
    errorMessage: receipt.failed
      ? 'Transaction reverted on Sepolia.'
      : status === 'FAILED'
        ? evidence?.message || 'Transaction receipt could not be verified against the expected contract event.'
        : null,
    createdAt: now,
    confirmedAt: status === 'CONFIRMED' ? now : null,
  };

  state.transactions.unshift(txRecord);
  applyTransactionConfirmationToDistribution(dist, txRecord);
  saveState(state);
  res.status(status === 'FAILED' ? 422 : 200).json({ transaction: txRecord, ...buildStateResponse(state) });
});

app.post('/api/transactions/verify-pending', async (_req, res) => {
  const state = loadState();
  const pending = state.transactions.filter((transaction) => transaction.status === 'PENDING');
  let updatedCount = 0;

  // Bound RPC concurrency to avoid overloading the public Sepolia endpoint.
  const results: Array<{ tx: BlockchainTransactionRecord; receipt: SepoliaReceiptLookup }> = [];
  for (let i = 0; i < pending.length; i += 4) {
    const batch = pending.slice(i, i + 4);
    const batchResults = await Promise.all(batch.map(async (tx) => ({
      tx,
      receipt: await fetchSepoliaReceipt(tx.txHash),
    })));
    results.push(...batchResults);
  }

  for (const { tx, receipt } of results) {
    if (!receipt.found || (!receipt.confirmed && !receipt.failed)) continue;
    const dist = state.distributions.find((d) => d.id === tx.distributionVersionId);
    const evidence = receipt.confirmed && dist
      ? verifyTransactionEvidence(tx.txType, dist, receipt)
      : null;
    tx.fromAddress = receipt.fromAddress;
    tx.toAddress = receipt.toAddress;
    tx.blockNumber = receipt.blockNumber;
    tx.status = receipt.failed ? 'FAILED' : evidence?.valid ? 'CONFIRMED' : 'FAILED';
    tx.errorMessage = receipt.failed
      ? 'Transaction reverted on Sepolia.'
      : tx.status === 'FAILED'
        ? evidence?.message || 'Transaction receipt could not be verified against the expected contract event.'
        : null;
    tx.developerIds = evidence?.valid ? evidence.developerIds : [];
    tx.amountMinor = evidence?.valid ? evidence.amountMinor || undefined : undefined;
    tx.confirmedAt = tx.status === 'CONFIRMED' ? new Date().toISOString() : null;
    if (dist) applyTransactionConfirmationToDistribution(dist, tx);
    updatedCount += 1;
  }

  if (updatedCount > 0) saveState(state);
  res.json({ updatedCount, ...buildStateResponse(state) });
});

function applyTransactionConfirmationToDistribution(
  dist: DistributionVersionRecord,
  tx: BlockchainTransactionRecord
) {
  if (tx.status !== 'CONFIRMED') return;

  if (tx.txType === 'CREATE_DISTRIBUTION') {
    dist.status = 'CREATED_ONCHAIN';
  } else if (tx.txType === 'FUND_ESCROW') {
    const previous = BigInt(dist.fundedTokenMinor || '0');
    const additional = BigInt(tx.amountMinor || '0');
    dist.fundedTokenMinor = (previous + additional).toString();
    dist.status = BigInt(dist.fundedTokenMinor) >= BigInt(dist.manifest.totalTokenMinor)
      ? 'FUNDED'
      : 'CREATED_ONCHAIN';
  } else if (tx.txType === 'APPROVE_DISTRIBUTION') {
    dist.status = 'APPROVED_ONCHAIN';
  } else if (tx.txType === 'REFUND') {
    if (dist.status !== 'COMPLETED') dist.status = 'CANCELLED';
  } else if (tx.txType === 'EXECUTE_PAYOUT') {
    // Only recipient IDs derived from verified RecipientPaid events may become PAID.
    const idSet = new Set(tx.developerIds);
    for (const line of dist.developerAllocations) {
      if (idSet.has(line.developerId) && line.paymentStatus !== 'PAID') {
        line.paymentStatus = 'PAID';
        line.txHash = tx.txHash;
        line.paidAt = tx.confirmedAt;
      }
    }
    const payableLines = dist.developerAllocations.filter((line) => BigInt(line.allocationTokenMinor) > 0n);
    const allPaid = payableLines.length > 0 && payableLines.every((line) => line.paymentStatus === 'PAID');
    dist.status = allPaid ? 'COMPLETED' : 'EXECUTING';
  }
}

app.post('/api/settings', (req, res) => {
  const state = loadState();
  const body = req.body || {};
  const distributionContractAddress = body.distributionContractAddress !== undefined
    ? String(body.distributionContractAddress || '').trim()
    : state.settings.distributionContractAddress;
  const defaultTokenAddress = body.defaultTokenAddress !== undefined
    ? String(body.defaultTokenAddress || '').trim()
    : state.settings.defaultTokenAddress;
  if (distributionContractAddress && !isAddress(distributionContractAddress)) {
    res.status(400).json({ error: 'Invalid distribution contract address.' });
    return;
  }
  if (defaultTokenAddress && !isAddress(defaultTokenAddress)) {
    res.status(400).json({ error: 'Invalid ERC-20 token address.' });
    return;
  }

  state.settings = {
    distributionContractAddress: String(distributionContractAddress || '').trim(),
    defaultTokenAddress: String(defaultTokenAddress || '').trim(),
  };

  if (state.project && defaultTokenAddress) {
    state.project.settlementTokenAddress = String(defaultTokenAddress).trim();
  }

  saveState(state);
  res.json(buildStateResponse(state));
});

// Guarantee unknown /api/* routes and API errors always return structured JSON (never index.html)
app.use('/api', (req, res) => {
  res.status(404).json({
    error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use('/api', (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status =
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 500;
  const message = err instanceof Error ? err.message : 'Unexpected API error.';
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});

async function startServer() {
  if (Boolean(ACCESS_USERNAME) !== Boolean(ACCESS_PASSWORD)) {
    throw new Error('APP_ACCESS_USERNAME and APP_ACCESS_PASSWORD must either both be set or both be empty.');
  }
  await initializeStorage();
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`OPEN TRACE server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
