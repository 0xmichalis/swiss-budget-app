import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { CategoryResult } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';
import * as llm from './llm.service.js';
import { buildMerchantProfiles, isAlwaysWorkMerchant, mayRetype, merchantKey, type MerchantProfile } from './merchant-memory.js';

// -------------------------
// Built-in Swiss merchant patterns
// -------------------------
const BUILT_IN_RULES: Array<{ pattern: RegExp; category: string }> = [
  // Self-transfers between own accounts
  { pattern: /transfer\s+to\s+(revolut|zkb|yuh|swisscard|ubs|postfinance|raiffeisen)/i, category: 'Internal Transfer' },
  { pattern: /transfer\s+from\s+(revolut|zkb|yuh|swisscard|ubs|postfinance|raiffeisen)/i, category: 'Internal Transfer' },
  // Credit card payoff
  { pattern: /transfer.*swisscard|swisscard.*payment|swisscard.*zahlung/i, category: 'Credit Card Payment' },
  { pattern: /coop(?!.*pronto)/i, category: 'Groceries' },
  { pattern: /migros/i, category: 'Groceries' },
  { pattern: /aldi/i, category: 'Groceries' },
  { pattern: /lidl/i, category: 'Groceries' },
  { pattern: /denner/i, category: 'Groceries' },
  { pattern: /volg/i, category: 'Groceries' },
  { pattern: /uber\s*eats/i, category: 'Dining Out' },
  { pattern: /restaurant/i, category: 'Dining Out' },
  { pattern: /mcdonald/i, category: 'Dining Out' },
  { pattern: /starbucks/i, category: 'Dining Out' },
  { pattern: /sbb/i, category: 'Transport' },
  { pattern: /zvv/i, category: 'Transport' },
  { pattern: /uber\s*trip/i, category: 'Transport' },
  { pattern: /bolt\b/i, category: 'Transport' },
  { pattern: /coop\s*pronto/i, category: 'Transport' },
  { pattern: /parking|parkhaus/i, category: 'Transport' },
  { pattern: /serafe/i, category: 'Housing' },
  { pattern: /swica|css|helsana|sanitas/i, category: 'Insurance' },
  { pattern: /amavita|sun\s*store|apotheke/i, category: 'Health & Beauty' },
  { pattern: /zalando/i, category: 'Shopping' },
  { pattern: /digitec|galaxus/i, category: 'Shopping' },
  { pattern: /ikea/i, category: 'Shopping' },
  { pattern: /swiss\s*intl|lufthansa|easyjet/i, category: 'Travel' },
  { pattern: /booking\.com|airbnb|hotel/i, category: 'Travel' },
  { pattern: /netflix|spotify|disney|canal\+|playstation/i, category: 'Entertainment' },
  { pattern: /fitness|gym/i, category: 'Entertainment' },
  { pattern: /your\s*payment.*thank\s*you/i, category: 'Transfers' },
];

// -------------------------
// Swisscard Merchant Category mapping
// -------------------------
const SWISSCARD_MAP: Record<string, string> = {
  'Groceries': 'Groceries',
  'Food and Drink': 'Dining Out',
  'Travel': 'Travel',
  'Entertainment': 'Entertainment',
  'Shopping': 'Shopping',
  'Auto': 'Transport',
  'Health and Beauty': 'Health & Beauty',
  'Payment': 'Transfers',
};

interface CategorizableTransaction {
  id: number;
  description: string;
  merchant?: string | null;
  category?: string | null;
  rawType?: string | null;
}

// Cache of learned/manual rules from DB (refreshed on each batch call)
let dbRulesCache: Array<{ pattern: string; category: string; priority: number }> | null = null;
let dbRulesCacheAt = 0;
const DB_RULES_TTL_MS = 60_000; // 1 minute cache

async function getDbRules(): Promise<Array<{ pattern: string; category: string; priority: number }>> {
  const now = Date.now();
  if (dbRulesCache && now - dbRulesCacheAt < DB_RULES_TTL_MS) {
    return dbRulesCache;
  }
  const rows = await db.select().from(schema.categoryRules);
  dbRulesCache = rows.map((r) => ({
    pattern: r.pattern,
    category: r.category,
    priority: r.priority ?? 0,
  }));
  dbRulesCacheAt = now;
  return dbRulesCache;
}

function invalidateDbRulesCache(): void {
  dbRulesCache = null;
}

/**
 * Everything that can be decided without calling a model, in order of trust:
 * explicit rules → what this merchant was labelled before → card-network category →
 * learned rules → built-in Swiss merchant patterns.
 */
export async function categorizeDeterministic(
  tx: CategorizableTransaction,
  profiles?: Map<string, MerchantProfile>,
): Promise<CategoryResult | null> {
  const text = [tx.description, tx.merchant].filter(Boolean).join(' ');

  // 1. Manual rules from DB (highest priority — sorted by priority desc)
  const dbRules = await getDbRules();
  const manualRules = dbRules
    .filter((r) => r.priority >= 0)
    .sort((a, b) => b.priority - a.priority);

  for (const rule of manualRules) {
    try {
      const re = new RegExp(rule.pattern, 'i');
      if (re.test(text)) {
        return { category: rule.category, confidence: 0.95, source: 'rule' };
      }
    } catch {
      // Invalid regex in DB — skip
    }
  }

  // 2. Merchant history
  const profile = profiles?.get(merchantKey(tx.merchant, tx.description));
  if (profile) {
    // One earlier row is a hint; several agreeing rows are close to a rule.
    const confidence = profile.samples >= 3 ? 0.7 + 0.2 * profile.agreement : 0.7;
    return { category: profile.category, confidence, source: 'history' };
  }

  // 3. Swisscard category mapping (rawType contains merchant category from Swisscard)
  if (tx.rawType) {
    const mapped = SWISSCARD_MAP[tx.rawType];
    if (mapped) {
      return { category: mapped, confidence: 0.85, source: 'swisscard' };
    }
  }

  // 4. Learned rules from DB (source = 'learned', lower priority)
  const learnedRules = dbRules.filter((r) => r.priority < 0);
  for (const rule of learnedRules) {
    try {
      const re = new RegExp(rule.pattern, 'i');
      if (re.test(text)) {
        return { category: rule.category, confidence: 0.75, source: 'rule' };
      }
    } catch {
      // skip
    }
  }

  // 5. Built-in patterns
  for (const rule of BUILT_IN_RULES) {
    if (rule.pattern.test(text)) {
      return { category: rule.category, confidence: 0.8, source: 'rule' };
    }
  }

  return null;
}

export async function categorize(
  tx: CategorizableTransaction,
  profiles?: Map<string, MerchantProfile>,
): Promise<CategoryResult | null> {
  const known = await categorizeDeterministic(tx, profiles);
  if (known) return known;

  // Last resort: ask the configured model.
  return categorizeWithAI(tx);
}

/** Profiles of every merchant that already has categorised rows. */
export async function loadMerchantProfiles(): Promise<Map<string, MerchantProfile>> {
  const rows = await db
    .select({
      id: schema.transactions.id,
      date: schema.transactions.date,
      description: schema.transactions.description,
      merchant: schema.transactions.merchant,
      category: schema.transactions.category,
      transactionType: schema.transactions.transactionType,
      personalShare: schema.transactions.personalShare,
      spreadMonths: schema.transactions.spreadMonths,
      isWorkRelated: schema.transactions.isWorkRelated,
    })
    .from(schema.transactions)
    .where(and(isNotNull(schema.transactions.category), eq(schema.transactions.isDuplicate, false)));
  return buildMerchantProfiles(rows);
}

export interface AutoCategorizeResult {
  total: number;
  categorized: number;
  /** Rows whose type was corrected from history (e.g. spending → transfer). */
  retyped: number;
  /** Rows that inherited a personal share, a spread or the work-expense flag from the merchant's earlier rows. */
  treatmentsApplied: number;
  /** Rows nothing could place — they need a human or the AI batch. */
  remaining: number;
}

/**
 * Categorise uncategorised rows without a model: rules, merchant history, built-ins.
 * Also carries over how the merchant's earlier rows were treated — type corrections,
 * the 50/50 share on shared bills, and multi-month spreads — so a fresh import does not
 * overstate spending until someone fixes it by hand. Scoped to one import batch when given.
 */
export async function autoCategorize(opts: { batchId?: string } = {}): Promise<AutoCategorizeResult> {
  const rows = await db
    .select()
    .from(schema.transactions)
    .where(
      and(
        isNull(schema.transactions.category),
        opts.batchId ? eq(schema.transactions.importBatchId, opts.batchId) : undefined,
      ),
    );
  const result: AutoCategorizeResult = { total: rows.length, categorized: 0, retyped: 0, treatmentsApplied: 0, remaining: 0 };
  if (rows.length === 0) return result;

  const profiles = await loadMerchantProfiles();
  for (const row of rows) {
    const decided = await categorizeDeterministic(row, profiles);
    if (!decided) {
      result.remaining++;
      // Still uncategorised, but a coworking charge is a work expense whatever it ends up labelled.
      if (!row.isWorkRelated && row.transactionType === 'spending' && isAlwaysWorkMerchant(row.merchant, row.description)) {
        await db.update(schema.transactions).set({ isWorkRelated: true }).where(eq(schema.transactions.id, row.id));
        result.treatmentsApplied++;
      }
      continue;
    }
    const update: Partial<typeof schema.transactions.$inferInsert> = {
      category: decided.category,
      categoryConfidence: decided.confidence,
      categorySource: decided.source,
    };

    // Treatment is only inherited when history agrees with the category we just chose.
    const profile = profiles.get(merchantKey(row.merchant, row.description));
    if (profile && profile.category === decided.category) {
      if (profile.transactionType && mayRetype(row.transactionType, profile.transactionType, row.amount)) {
        update.transactionType = profile.transactionType;
        result.retyped++;
      }
      const stillSpending = (update.transactionType ?? row.transactionType) === 'spending';
      let treated = false;
      if (stillSpending && row.personalShare == null && profile.personalShare != null) {
        update.personalShare = profile.personalShare;
        treated = true;
      }
      if (stillSpending && row.spreadMonths == null && profile.spreadMonths != null) {
        update.spreadMonths = profile.spreadMonths;
        update.spreadStart = row.date.slice(0, 7);
        treated = true;
      }
      if (stillSpending && !row.isWorkRelated && profile.workRelated) {
        update.isWorkRelated = true;
        treated = true;
      }
      if (treated) result.treatmentsApplied++;
    }
    if (!row.isWorkRelated && !update.isWorkRelated && row.transactionType === 'spending' && isAlwaysWorkMerchant(row.merchant, row.description)) {
      update.isWorkRelated = true;
      result.treatmentsApplied++;
    }

    await db.update(schema.transactions).set(update).where(eq(schema.transactions.id, row.id));
    result.categorized++;
  }

  logger.info({ ...result, batchId: opts.batchId }, 'Auto-categorised transactions');
  return result;
}

const VALID_CATEGORIES = [
  'Income', 'Savings', 'Internal Transfer', 'Groceries', 'Dining Out', 'Coffee',
  'Transport', 'Shopping', 'Entertainment', 'Travel', 'Insurance', 'Utilities',
  'Housing', 'Health & Beauty', 'Taxes', 'Investments', 'Credit Card Payment',
  'Transfers', 'Memberships', 'Subscriptions', 'Flights', 'Hotels',
];

async function categorizeWithAI(tx: CategorizableTransaction): Promise<CategoryResult | null> {
  const prompt = `You are a financial transaction categorizer for a Swiss personal budget app.

Categorize this transaction into EXACTLY ONE of these categories:
${VALID_CATEGORIES.join(', ')}

Transaction details:
- Description: ${tx.description}
- Merchant: ${tx.merchant || 'N/A'}

Respond with ONLY the category name, nothing else. If unsure, respond with the best guess.`;

  const response = await llm.generate(prompt, {
    temperature: 0.1,
    maxTokens: 30,
    disableReasoning: config().OPENAI_COMPATIBLE_DISABLE_CATEGORY_REASONING,
  });
  if (!response) return null;

  // Clean the response and validate it's a known category
  const cleaned = response.trim().replace(/['"]/g, '');
  const matched = VALID_CATEGORIES.find(
    (c) => c.toLowerCase() === cleaned.toLowerCase(),
  );

  if (matched) {
    logger.info({ txId: tx.id, category: matched }, 'AI categorized transaction');
    return { category: matched, confidence: 0.7, source: 'ai' };
  }

  // Try partial match (LLM might say "Dining out" instead of "Dining Out")
  const partial = VALID_CATEGORIES.find(
    (c) => cleaned.toLowerCase().includes(c.toLowerCase()) || c.toLowerCase().includes(cleaned.toLowerCase()),
  );

  if (partial) {
    logger.info({ txId: tx.id, category: partial }, 'AI categorized transaction (partial match)');
    return { category: partial, confidence: 0.6, source: 'ai' };
  }

  logger.warn({ txId: tx.id }, 'AI returned unknown category');
  return null;
}

export async function categorizeBatch(
  transactions: CategorizableTransaction[],
): Promise<Array<{ id: number; result: CategoryResult | null }>> {
  const results: Array<{ id: number; result: CategoryResult | null }> = [];
  const profiles = await loadMerchantProfiles();

  for (const tx of transactions) {
    const result = await categorize(tx, profiles);
    results.push({ id: tx.id, result });

    if (result) {
      // Persist the category back to the transaction
      try {
        await db
          .update(schema.transactions)
          .set({
            category: result.category,
            categoryConfidence: result.confidence,
            categorySource: result.source,
          })
          .where(eq(schema.transactions.id, tx.id));
      } catch (err) {
        logger.warn({ err, txId: tx.id }, 'Failed to persist category for transaction');
      }
    }
  }

  return results;
}

/**
 * Extract a simple keyword pattern from a description/merchant string.
 * Tries to find the longest meaningful word to use as the pattern.
 */
function extractPattern(description: string, merchant?: string | null): string {
  const source = merchant || description;
  // Strip common noise words and take first meaningful token
  const cleaned = source
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 2)
    .join('\\s*');

  return cleaned.length > 0 ? cleaned : source.slice(0, 20).trim();
}

export async function learnFromOverride(
  transactionId: number,
  description: string,
  merchant: string | null | undefined,
  newCategory: string,
): Promise<void> {
  const pattern = extractPattern(description, merchant);

  // Update the transaction itself
  await db
    .update(schema.transactions)
    .set({
      category: newCategory,
      categoryConfidence: 1.0,
      categorySource: 'manual',
    })
    .where(eq(schema.transactions.id, transactionId));

  // Save as a learned rule with negative priority (lower than manual rules)
  await db.insert(schema.categoryRules).values({
    pattern,
    category: newCategory,
    priority: -1,
    source: 'learned',
  });

  invalidateDbRulesCache();
  logger.info({ transactionId, pattern, newCategory }, 'Learned new category rule from override');
}

export async function getRules(): Promise<
  Array<{ id: number; pattern: string; category: string; priority: number; source: string }>
> {
  const rows = await db.select().from(schema.categoryRules);
  return rows.map((r) => ({
    id: r.id,
    pattern: r.pattern,
    category: r.category,
    priority: r.priority ?? 0,
    source: r.source ?? 'manual',
  }));
}

export async function addRule(
  pattern: string,
  category: string,
): Promise<{ id: number; pattern: string; category: string; priority: number; source: string }> {
  const inserted = await db
    .insert(schema.categoryRules)
    .values({ pattern, category, priority: 0, source: 'manual' })
    .returning();

  invalidateDbRulesCache();

  const row = inserted[0]!;
  return {
    id: row.id,
    pattern: row.pattern,
    category: row.category,
    priority: row.priority ?? 0,
    source: row.source ?? 'manual',
  };
}
