// Tuning knobs for the fresh-launch sniper. Every value here is a plain
// constant so a run replays byte for byte: no clock, no dice, no disk.
// Money amounts are lamports (1 SOL = 1_000_000_000). Ratios are basis
// points unless the name says otherwise.

export const LAMPORTS = {
  oneSol: 1_000_000_000n,
  creatorSeedLow: 150_000_000n, // creator's create-slot buy must reach 0.15 SOL
  creatorSeedHigh: 1_500_000_000n, // ... and stay at or under 1.5 SOL
  reserveFloor: 3_000_000_000n, // real SOL reserves needed before a main entry
  trancheAim: 400_000_000n, // wanted spend per buy; the harness cap usually binds first
  smallestMainBuy: 15_000_000n, // skip dust entries the cap squeezes below this
  probeSpend: 12_000_000n, // guardrail probe size, just over the 0.01 SOL round-trip line
  probeReserveFloor: 1_200_000_000n, // probes still need enough depth to fill and exit
  cashCushion: 250_000_000n, // keep this much SOL idle for fees and later batches
} as const;

export const TIMING = {
  firstEntryAge: 1, // earliest slot offset from CreateEvent worth judging
  lastEntryAge: 10, // demand must show itself inside this launch window
  addSpacing: 3, // slots between two buys on the same mint
  longestHold: 45, // main positions are flattened after this many slots
  probeHold: 14, // probes cycle faster; they exist to bank round trips
  probeLastAge: 40, // a probe candidate must still be young
  forgetAfter: 320, // drop watch state for mints idle this long with no stake
} as const;

export const FILTER = {
  outsideBuyersNeeded: 6, // distinct buyers other than the creator
  sellShareCapBps: 3000, // other wallets' sell volume vs buy volume, at most 30%
  buysPerMintCap: 3, // opening buy plus follow-up tranches, three fills in all
  addFloorBps: 8500, // an add needs price at 85% or more of the last fill price
  roundTripGoal: 28, // distinct coins to round-trip; the guardrail asks for 20
  probesAtOnce: 2, // concurrent guardrail probes, so main entries keep room
} as const;

export const EXITS = {
  profitBps: 700, // bank the position at +7% mark-to-cost
  lossBps: 1200, // cut the position at -12% mark-to-cost
  buySlipBps: 1500, // a fill worse than 15% past decision reserves is refused
  sellSlipBps: 6000, // exits favour certainty over price; fees are small next to a trap
} as const;
