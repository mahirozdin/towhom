# License record: gliner25-multi-decide

> Recorded 2026-12-09 — P9.02 · Policy: [ADR-0008](../../../docs/adr/0008-decision-model.md), [ADR-0014](../../../docs/adr/0014-license-cla-dependency-policy.md)

| Item | License | Evidence |
|---|---|---|
| Weights `fastino/GLiNER2.5-multi-Decide` @ `36e46e4c94b7` | Apache-2.0 | Card metadata `license: apache-2.0` and Details section; the repository has no LICENSE file (G-06 audit, 2026-12-08) |
| Base `fastino/gliner2.5-multi-v1` | Apache-2.0 | Card |
| Encoder mDeBERTa-v3-base | MIT | Microsoft model card |
| Runtime reference `gliner2` 2.2.0 (bake-off only, not shipped) | Apache-2.0 | PyPI metadata |

Verdict: permissive; redistribution in the self-hosted image is compatible with AGPL-3.0-only (Apache-2.0 §4:
keep this record and the attribution in `NOTICE`). Flag: training data undisclosed (provenance), recorded in
[DATASHEET.md](DATASHEET.md). The Apache-2.0 text: <https://www.apache.org/licenses/LICENSE-2.0>.
