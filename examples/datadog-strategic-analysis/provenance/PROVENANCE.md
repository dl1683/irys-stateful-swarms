# Datadog Example Provenance

This directory records the provenance of the [Datadog strategic analysis](../COMPARISON.md).

## Capture window

The example was captured on June 4-5, 2026. The task instruction is preserved in `../task.json`; the resulting memo and selected board snapshots are tracked alongside it.

## Artifacts and checksums

All checksums are SHA-256.

| Artifact | SHA-256 |
| --- | --- |
| [`../output.docx`](../output.docx) | `366bedb187b63eb752f520bb3d4fd6de9ece2f4ba20588197f6847a0ec5a1312` |
| `../swarm/blackboard_iter_12_supervisor_approved_0.json` | `2a89de9a982cca89dc9b46f155cca0a5c394825c13cda4b87ee46e929b586748` |

The initial and intermediate snapshots are also tracked in `../swarm/` for comparison with the final state.

## Public source documents

The analysis used Datadog annual reports from SEC EDGAR, identified by these accession numbers:

| Fiscal year | Accession number |
| --- | --- |
| 2019 | `0001564590-20-006422` |
| 2020 | `0001564590-21-009770` |
| 2021 | `0001561550-22-000009` |
| 2022 | `0001561550-23-000006` |
| 2023 | `0001561550-24-000009` |
| 2024 | `0001561550-25-000025` |
| 2025 | `0001628280-26-008819` |

The originals can be retrieved through [SEC EDGAR](https://www.sec.gov/edgar/search/).

## Verify artifact hashes

On Linux or macOS:

```bash
sha256sum examples/datadog-strategic-analysis/output.docx
sha256sum examples/datadog-strategic-analysis/swarm/blackboard_iter_12_supervisor_approved_0.json
```

On Windows:

```powershell
Get-FileHash examples/datadog-strategic-analysis/output.docx -Algorithm SHA256
Get-FileHash examples/datadog-strategic-analysis/swarm/blackboard_iter_12_supervisor_approved_0.json -Algorithm SHA256
```

## Reproduce the investigation

From the repository root, configure a caller as described in the root README and run:

```bash
irys run demo/datadog-strategy --output results/datadog-repro
```

Model outputs can vary between runs. The instruction, public source identity, output artifact, and captured board snapshots provide the stable comparison points for this published example.
