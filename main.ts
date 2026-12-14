// Entrypoint: hand the sniper to the replay shim. The shim speaks the
// hello/batch/done protocol on stdin and stdout; this file only wires
// the strategy in and starts the loop. Diagnostics, if any ever appear,
// belong on stderr so the reply stream stays clean.

import { runBot } from './vendor/makefun-bot.ts';
import { makeSniper } from './strategy.ts';

const sniper = makeSniper();

// onHello has nothing to prepare: all state grows from batch events.
// onBatch returns the orders decided on that slot; the shim validates
// them, echoes the batch sequence, and tracks fills for us.
await runBot({
  onBatch(state, batch) {
    return sniper.onBatch(state, batch);
  },
});
