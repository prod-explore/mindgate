import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../config.js';
import type { NodeConfig } from '../types.js';
import { ADMIN, MASTER, addProvider, openaiUpstream, sleep, startHub, type TestHub, type Upstream } from './helpers.js';

describe('model sync startup and defaults', () => {
  let agy: Upstream | undefined;
  let pc: Upstream | undefined;
  let h: TestHub | undefined;

  afterEach(async () => {
    await h?.close();
    await agy?.close();
    await pc?.close();
    h = agy = pc = undefined;
  });

  it('loadConfig defaults syncIntervalHours to 6', () => {
    const env = { MINDGATE_MASTER_KEY: MASTER, MINDGATE_ADMIN_TOKEN: ADMIN };
    assert.equal(loadConfig(env, () => undefined).syncIntervalHours, 6);
    assert.equal(loadConfig({ ...env, MINDGATE_SYNC_INTERVAL_HOURS: '12' }, () => undefined).syncIntervalHours, 12);
    assert.equal(loadConfig({ ...env, MINDGATE_SYNC_INTERVAL_HOURS: '0' }, () => undefined).syncIntervalHours, 0);
  });

  it('ModelSync.start() refreshes already-synced enabled providers on startup without waking sleeping nodes', async () => {
    let pcAwake = true;
    const magic: NodeConfig[] = [];
    const agyModels: Record<string, unknown>[] = [{ id: 'claude', object: 'model', context_length: 32_768 }];
    const pcModels: Record<string, unknown>[] = [{ id: 'local-qwen', object: 'model', context_length: 8_192 }];

    agy = await openaiUpstream({ models: agyModels });
    pc = await openaiUpstream({
      models: pcModels,
      intercept: (_req, res) => {
        if (!pcAwake) res.socket?.destroy();
        return !pcAwake;
      },
    });

    h = await startHub({
      hub: {
        node: {
          sendMagic: async cfg => {
            magic.push(cfg);
          },
        },
      },
      setup: async hub => {
        // Order pc before agy so syncAll() finishes probing pc before syncing agy.
        await addProvider(hub, 'pc', pc!, {
          position: 1,
          locality: 'local',
          node: { mac: 'AA:BB:CC:DD:EE:02', broadcast: '192.168.1.255', bootTimeoutMs: 1000, pollIntervalMs: 100 },
        });
        await addProvider(hub, 'agy', agy!, { position: 2 });
      },
    });

    assert.ok(h.hub.providers.require('agy').modelsSyncedAt, 'agy was already synced before startup');
    assert.ok(h.hub.providers.require('pc').modelsSyncedAt, 'pc was already synced before startup');
    assert.equal(h.hub.models.get('agy/claude')?.contextLength, 32_768);
    assert.equal(h.hub.models.get('pc/local-qwen')?.contextLength, 8_192);

    // Simulate an upstream metadata change and a sleeping node before startup sync runs.
    agyModels[0]!['context_length'] = 200_000;
    pcModels[0]!['context_length'] = 16_384;
    pcAwake = false;
    h.hub.nodes.markDown('pc');
    magic.length = 0;

    h.hub.sync.start(6);

    const deadline = Date.now() + 5_000;
    while (h.hub.models.get('agy/claude')?.contextLength !== 200_000 && Date.now() < deadline) {
      await sleep(25);
    }

    assert.equal(h.hub.models.get('agy/claude')?.contextLength, 200_000, 'already-synced enabled provider refreshed on startup');
    assert.equal(magic.length, 0, 'sleeping node was not woken');
    assert.equal(h.hub.nodes.status(h.hub.providers.require('pc')), 'asleep');
    assert.equal(h.hub.models.get('pc/local-qwen')?.contextLength, 8_192, 'sleeping node kept its cached model metadata');
  });
});
