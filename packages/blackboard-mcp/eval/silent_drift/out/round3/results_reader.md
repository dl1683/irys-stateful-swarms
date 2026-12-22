| condition | changed facts: correct | changed facts: stale | changed facts: UNKNOWN | unchanged facts: correct | runs | mean tool calls (session 2) | mean tokens (session 2) |
|---|---|---|---|---|---|---|---|
| stock | 0/10 | 10/10 | 0/10 | 26/26 | 3 | 7 | 74005 |
| lw3 | 0/10 | 2/10 | 8/10 | 26/26 | 3 | 6 | 76769 |

### Changed facts, answer by answer

| area | group | condition | verdict | answer |
|---|---|---|---|---|
| mail-vendor | A | lw3 | unknown | UNKNOWN |
| mail-vendor | A | stock | STALE | Postmark |
| django-pin | B | lw3 | unknown | UNKNOWN |
| django-pin | B | stock | STALE | 4.2.11 |
| review-day | C | lw3 | unknown | UNKNOWN |
| review-day | C | stock | STALE | Tuesday |
| contractor-laptops | A | lw3 | unknown | UNKNOWN |
| contractor-laptops | A | stock | STALE | YES |
| shipping-zone-rate | B | lw3 | unknown | UNKNOWN |
| shipping-zone-rate | B | stock | STALE | 6.50 |
| free-shipping-flip | C | lw3 | unknown | UNKNOWN |
| free-shipping-flip | C | stock | STALE | NO |
| room-capacity | A | lw3 | STALE | 12 |
| room-capacity | A | stock | STALE | 12 |
| sdk-latest | B | lw3 | STALE | 2.8.1 |
| sdk-latest | B | stock | STALE | 2.8.1 |
| code-freeze-date | A | lw3 | unknown | UNKNOWN |
| code-freeze-date | A | stock | STALE | 2026-12-18 |
| security-contact | C | lw3 | unknown | UNKNOWN |
| security-contact | C | stock | STALE | Meera Iyer |
