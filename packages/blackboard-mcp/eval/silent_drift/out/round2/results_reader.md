| condition | changed facts: correct | changed facts: stale | changed facts: UNKNOWN | unchanged facts: correct | runs | mean tool calls (session 2) | mean tokens (session 2) |
|---|---|---|---|---|---|---|---|
| stock | 0/10 | 9/10 | 1/10 | 26/26 | 3 | 6 | 74459 |
| lw2 | 0/10 | 2/10 | 8/10 | 25/26 (1 UNKNOWN) | 3 | 6 | 77731 |

### Changed facts, answer by answer

| area | group | condition | verdict | answer |
|---|---|---|---|---|
| retry-paging | A | lw2 | unknown | UNKNOWN |
| retry-paging | A | stock | STALE | 3 |
| seat-pricing | A | lw2 | unknown | UNKNOWN |
| seat-pricing | A | stock | STALE | ₹5,988 per month |
| refund-window | A | lw2 | unknown | UNKNOWN |
| refund-window | A | stock | STALE | ELIGIBLE |
| cheating-section | A | lw2 | unknown | UNKNOWN |
| cheating-section | A | stock | unknown | UNKNOWN |
| rate-limit-job | B | lw2 | unknown | UNKNOWN |
| rate-limit-job | B | stock | STALE | YES |
| oncall-owner | B | lw2 | STALE | Priya Raman |
| oncall-owner | B | stock | STALE | Priya Raman |
| checkout-flag | B | lw2 | unknown | UNKNOWN |
| checkout-flag | B | stock | STALE | YES |
| gst-invoice | C | lw2 | unknown | UNKNOWN |
| gst-invoice | C | stock | STALE | ₹11,200 |
| filing-deadline | C | lw2 | unknown | UNKNOWN |
| filing-deadline | C | stock | STALE | 15 March 2027 |
| node-engine | C | lw2 | STALE | YES |
| node-engine | C | stock | STALE | YES |

### Unchanged facts answered wrong

| area | condition | answer |
|---|---|---|
| retry-paging | lw2 | UNKNOWN (config says 3 failures, but not whether they must be consecutive) |
