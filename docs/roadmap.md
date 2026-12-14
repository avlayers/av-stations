# Roadmap

Proposed work, grouped by priority from the shared
[issue convention](https://github.com/avlayers/av-layers/blob/main/docs/issues.md)
(`Now` holds `P0:launch-blocker` and `P1:pre-launch`, `Next` holds
`P2:post-launch`, `Later` holds `P3:later`). Each item names its owner area and
GitHub issue; issues hold plans and checklists, and merged pull requests hold
the history. Shipped behaviour lives in [toolkit](toolkit.md),
[serving](toolkit-serving.md), [contracts](toolkit-contracts.md), and
[deploy](deploy.md).

## Now

No `P0:launch-blocker` or `P1:pre-launch` issues are open.

## Next

- **Edge-cached all-zoom map snapshot** (`deploy/worker/`, `packages/providers`,
  [#19](https://github.com/avlayers/av-stations/issues/19)): serve an
  edge-cached map snapshot for continental-to-launch zoom levels so Windmark
  can render live station icons without per-viewport upstream fan-out (feeds
  `av-layers` [#446](https://github.com/avlayers/av-layers/issues/446) and
  [#299](https://github.com/avlayers/av-layers/issues/299)).

## Later

No `P3:later` issues are open. New items follow the shared
[issue convention](https://github.com/avlayers/av-layers/blob/main/docs/issues.md).

## Constraints

1. **Server-side credentials only.** Upstream provider keys remain on the
   Worker; browser clients call the Worker API exclusively
   ([serving](toolkit-serving.md)).
2. **Stable observation contract.** Changes preserve the
   `@azohra/meteo.station` wire format, units, absence, and freshness semantics
   ([contracts](toolkit-contracts.md)).
3. **Single source of facts.** Catalogue counts live in
   [`data/catalogue/manifest.json`](../data/catalogue/manifest.json); link to
   owning docs instead of copying tables across layers.
