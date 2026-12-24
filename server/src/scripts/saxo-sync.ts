#!/usr/bin/env tsx
/**
 * Saxo portfolio sync — CLI.
 *
 * Usage:
 *   tsx src/scripts/saxo-sync.ts                # sync positions + balances (live only)
 *   tsx src/scripts/saxo-sync.ts --status       # connection state only
 *   tsx src/scripts/saxo-sync.ts --verify       # fetch and print, write nothing
 *   tsx src/scripts/saxo-sync.ts --diff         # compare live vs stored, no writes
 *   tsx src/scripts/saxo-sync.ts --resolve      # extend the UIC/ISIN bridge only
 *
 * On SAXO_ENVIRONMENT=sim only --status and --verify are permitted; the sim
 * account holds a fake $100k book and writing it would corrupt real holdings.
 */
import './load-env.js';
import { safeError } from '../utils/safe-error.js';
import { saxoClient, SaxoNotConnectedError } from '../external/saxo.client.js';
import {
  syncSaxoPortfolio,
  diffSaxoAgainstStored,
  resolveInstrumentsForKnownIsins,
  verifySaxoConnection,
  SaxoSimWriteError,
} from '../services/saxo.service.js';

const args = new Set(process.argv.slice(2));

function fmt(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : n.toLocaleString('en-CH', { maximumFractionDigits: 2 });
}

async function main() {
  const status = await saxoClient.getStatus();

  if (args.has('--status')) {
    console.log('\n── Saxo connection ──\n');
    console.log(`  configured (app key/secret): ${status.configured ? 'yes' : 'NO'}`);
    console.log(`  connected (refresh token):   ${status.connected ? 'yes' : 'NO'}`);
    console.log(`  environment:                 ${status.environment ?? '—'}`);
    console.log(`  access token expires:        ${status.accessTokenExpiresAt ?? '—'}`);
    console.log(
      `  refresh token expires:       ${status.refreshTokenExpiresAt ?? '—'}${status.refreshTokenExpired ? '  ⚠️ EXPIRED' : ''}`
    );
    console.log(`  last refreshed:              ${status.lastRefreshedAt ?? 'never'}`);
    if (status.lastError) console.log(`  last error:                  ${status.lastError}`);
    if (!status.configured) {
      console.log('\n  Add the Saxo app key and secret under API Keys in Settings, then visit');
      console.log('  http://localhost:3001/api/saxo/connect once to authorise.\n');
    } else if (!status.connected) {
      console.log('\n  Visit http://localhost:3001/api/saxo/connect once to authorise.\n');
    } else {
      console.log('');
    }
    process.exit(0);
  }

  if (!status.configured) {
    console.error('Saxo is not configured — add the app key and secret under API Keys in Settings.');
    process.exit(1);
  }

  if (args.has('--verify')) {
    const v = await verifySaxoConnection();
    console.log('\n── Saxo connection verify (nothing written) ──\n');
    console.log(`  environment:  ${v.environment}${v.environment === 'sim' ? '  (fake $100k account)' : ''}`);
    console.log(`  client:       ${v.clientName ?? '—'}`);
    console.log(`  cash:         ${fmt(v.cashBalance)} ${v.cashCurrency ?? ''}`);
    console.log(`  positions:    ${v.positionCount}\n`);
    if (v.positionCount > 0) {
      console.log(`  ${'symbol'.padEnd(14)}${'uic'.padStart(9)}${'qty'.padStart(12)}${'value'.padStart(14)}  currency`);
      console.log(`  ${'─'.repeat(60)}`);
      for (const p of v.positions) {
        console.log(
          `  ${p.symbol.slice(0, 13).padEnd(14)}${String(p.uic ?? '—').padStart(9)}${fmt(p.quantity).padStart(12)}${fmt(p.marketValue).padStart(14)}  ${p.currency}`
        );
      }
    }
    console.log(
      v.environment === 'sim'
        ? '\n  These are simulation positions and were NOT written. Switch to SAXO_ENVIRONMENT=live to sync for real.\n'
        : '\n  Nothing was written. Run without --verify to sync.\n'
    );
    process.exit(0);
  }

  if (args.has('--resolve')) {
    const resolved = await resolveInstrumentsForKnownIsins();
    console.log(`Resolved ${resolved} new UIC↔ISIN mapping(s).`);
    process.exit(0);
  }

  if (args.has('--diff')) {
    const diffs = await diffSaxoAgainstStored();
    console.log(`\n── Live vs stored quantities (${diffs.length} difference(s)) ──\n`);
    if (diffs.length === 0) {
      console.log('  Stored holdings match Saxo exactly.\n');
    } else {
      for (const d of diffs) {
        console.log(
          `  ${(d.symbol ?? '?').padEnd(14)} ${(d.isin ?? 'no ISIN').padEnd(14)} stored=${fmt(d.storedQty).padStart(10)}   live=${fmt(d.liveQty).padStart(10)}`
        );
      }
      console.log('\n  Run without --diff to write the live figures.\n');
    }
    process.exit(0);
  }

  const result = await syncSaxoPortfolio();
  console.log('\n── Saxo sync ──\n');
  console.log(`  snapshot date:        ${result.snapshotDate}`);
  console.log(`  positions written:    ${result.positions}`);
  console.log(`  accounts updated:     ${result.accountsUpdated}`);
  console.log(`  instruments resolved: ${result.instrumentsResolved}`);
  console.log(`  total value:          ${fmt(result.totalValueChf)} CHF`);
  if (result.unmappedPositions.length > 0) {
    console.log(
      `\n  ⚠️  ${result.unmappedPositions.length} position(s) have no ISIN mapping and will not join`
    );
    console.log(`      isin_ticker_map until resolved: ${result.unmappedPositions.join(', ')}`);
  }
  console.log('');
  process.exit(0);
}

main().catch((err) => {
  if (err instanceof SaxoSimWriteError) {
    console.error(`\n${err.message}\n`);
    process.exit(3);
  }
  if (err instanceof SaxoNotConnectedError) {
    console.error(`\n${err.message}\n`);
    process.exit(2);
  }
  // The raw error can hold the request with its Authorization header.
  console.error(safeError(err));
  process.exit(1);
});
