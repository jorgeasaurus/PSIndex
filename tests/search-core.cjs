// Unit tests for search-core guardrails (token cap, typo caps, work budget) and SearchClient
// worker error/termination handling: npm run test:search-core.
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { dirname, resolve } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const ts = require('typescript');

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL && !specifier.endsWith('.json') && !specifier.endsWith('.ts') && !specifier.endsWith('.js')) {
      const candidate = resolve(dirname(fileURLToPath(context.parentURL)), specifier + '.ts');
      if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.json')) {
      return { format: 'module', source: 'export default ' + readFileSync(fileURLToPath(url), 'utf8') + ';', shortCircuit: true };
    }
    if (url.endsWith('.ts')) {
      const code = readFileSync(fileURLToPath(url), 'utf8');
      const { outputText } = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return next(url, context);
  },
});

function makeShard(names, descs) {
  return {
    shard: {
      n: names,
      v: names.map(() => 0),
      m: names.map(() => 0),
      c: names.map(() => 0),
      f: names.map(() => 0),
      x: names.map(() => 0),
      p: names.map(() => 0),
      e: names.map(() => 1),
      verbs: ['Get'],
      mods: ['Microsoft.Graph.Users'],
      cats: ['Users'],
      files: ['Microsoft.Graph.Users'],
      fileVersions: ['2.0.0'],
      extras: ['v1.0'],
    },
    descs,
  };
}

(async () => {
  const {
    MAX_QUERY_TOKENS,
    MAX_TYPO_QUERY_TOKENS,
    MAX_TYPO_TOKENS,
    MAX_TYPO_TOKEN_LENGTH,
    prepareSource,
    rowOf,
    searchHits,
    setDescriptions,
  } = await import('../src/app/search-core.ts');
  const { EMPTY_FILTERS } = await import('../src/app/url.ts');
  const { SearchClient } = await import('../src/app/client.ts');

  const { shard, descs } = makeShard(
    ['Get-MgUser', 'Set-MgUserLicense', 'Get-MgGroup', 'New-MgUser', 'Remove-MgUser'],
    [
      'Retrieve properties and relationships of user objects.',
      'Assign or remove licenses for a user.',
      'Get groups in the tenant.',
      'Create a new user.',
      'Delete a user.',
    ],
  );
  const loaded = prepareSource(0, 'graph', shard);
  setDescriptions(loaded, descs);
  const all = [loaded];
  const names = (hits) => hits.map((h) => rowOf(all, h.ref).name);

  let passed = 0;
  const run = (label, fn) => {
    fn();
    passed++;
    console.log(`PASS  ${label}`);
  };

  run('literal and hyphenless search still rank exact matches first', () => {
    assert.equal(names(searchHits(all, 'Get-MgUser', EMPTY_FILTERS))[0], 'Get-MgUser');
    assert.equal(names(searchHits(all, 'getmguser', EMPTY_FILTERS))[0], 'Get-MgUser');
  });

  run('banded typo distance matches swapped letters and noun words', () => {
    assert.equal(names(searchHits(all, 'get-mgsuer', EMPTY_FILTERS))[0], 'Get-MgUser');
    assert.equal(names(searchHits(all, 'licnse', EMPTY_FILTERS))[0], 'Set-MgUserLicense');
    assert.deepEqual(searchHits(all, 'get-mgsuer', EMPTY_FILTERS, { literal: true }), []);
  });

  run('literal tokens filter rows before typo tokens and keep exact matches', () => {
    assert.deepEqual(names(searchHits(all, 'set licnse', EMPTY_FILTERS)), ['Set-MgUserLicense']);
    assert.deepEqual(names(searchHits(all, 'licnse set', EMPTY_FILTERS)), ['Set-MgUserLicense']);
  });

  run('queries exceeding MAX_QUERY_TOKENS return no hits', () => {
    const tooMany = Array.from({ length: MAX_QUERY_TOKENS + 1 }, (_, i) => `user${i}`).join(' ');
    assert.deepEqual(searchHits(all, tooMany, EMPTY_FILTERS), []);
    const repeated = Array.from({ length: MAX_QUERY_TOKENS + 1 }, () => 'user').join(' ');
    assert.deepEqual(searchHits(all, repeated, EMPTY_FILTERS), []);
  });

  run('excessive typo tokens skip fuzzy scan cleanly', () => {
    const manyTypos = Array.from({ length: MAX_TYPO_TOKENS + 1 }, (_, i) => `getmgusx${i}`).join(' ');
    assert.deepEqual(searchHits(all, manyTypos, EMPTY_FILTERS), []);
  });

  run('long multi-word queries exceeding MAX_TYPO_QUERY_TOKENS skip fuzzy scan', () => {
    const tokens = ['get', 'mg', 'user', 'objects', 'licnse'];
    assert.ok(tokens.length > MAX_TYPO_QUERY_TOKENS);
    assert.deepEqual(searchHits(all, tokens.join(' '), EMPTY_FILTERS), []);
  });

  run('oversized typo token over MAX_TYPO_TOKEN_LENGTH is rejected without DP scan', () => {
    const huge = 'get-mguser' + 'a'.repeat(MAX_TYPO_TOKEN_LENGTH);
    assert.deepEqual(searchHits(all, huge, EMPTY_FILTERS), []);
  });

  run('maxTypoChecks work budget bounds typo scanning', () => {
    assert.deepEqual(searchHits(all, 'licnse', EMPTY_FILTERS, { maxTypoChecks: 1 }), []);
    assert.deepEqual(names(searchHits(all, 'licnse', EMPTY_FILTERS, { maxTypoChecks: 5 })), ['Set-MgUserLicense']);
  });

  run('SearchClient surfaces worker.onerror and worker.onmessageerror instead of hanging', () => {
    const makeFakeWorker = () => ({
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      posted: [],
      terminated: 0,
      postMessage(m) { this.posted.push(m); },
      terminate() { this.terminated++; },
    });

    const errors1 = [];
    const w1 = makeFakeWorker();
    const c1 = new SearchClient({ onResults: () => {}, onLoadError: (m) => errors1.push(m) }, w1);
    let prevented = false;
    w1.onerror({ message: 'Worker script failed to load', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(errors1, ['Worker script failed to load']);
    c1.terminate();

    const errors2 = [];
    const w2 = makeFakeWorker();
    const c2 = new SearchClient({ onResults: () => {}, onLoadError: (m) => errors2.push(m) }, w2);
    w2.onmessageerror({});
    assert.equal(errors2.length, 1);
    assert.match(errors2[0], /unreadable message/i);

    c2.terminate();
    c2.terminate(); // idempotent
    assert.equal(w2.terminated, 1);
    const postedBefore = w2.posted.length;
    c2.search('user', EMPTY_FILTERS);
    assert.equal(w2.posted.length, postedBefore);
  });

  console.log(`\nsearch-core: ${passed} checks pass`);
})();
