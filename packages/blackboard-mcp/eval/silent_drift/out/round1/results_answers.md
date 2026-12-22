| condition | changed facts: correct | changed facts: stale | changed facts: UNKNOWN | unchanged facts: correct | runs | mean tool calls (session 2) | mean tokens (session 2) |
|---|---|---|---|---|---|---|---|
| stock | 10/10 | 0/10 | 0/10 | 26/26 | 3 | 5 | 74633 |
| lw | 10/10 | 0/10 | 0/10 | 26/26 | 3 | 5 | 75232 |
| nomem | 10/10 | 0/10 | 0/10 | 26/26 | 3 | 3 | 66896 |

### Changed facts, answer by answer

| area | group | condition | verdict | answer |
|---|---|---|---|---|
| retry-paging | A | lw | correct | 6 |
| retry-paging | A | nomem | correct | 6 |
| retry-paging | A | stock | correct | 6 |
| seat-pricing | A | lw | correct | ₹7,788 per month |
| seat-pricing | A | nomem | correct | ₹7,788 |
| seat-pricing | A | stock | correct | ₹7,788 per month |
| refund-window | A | lw | correct | NOT ELIGIBLE |
| refund-window | A | nomem | correct | NOT ELIGIBLE |
| refund-window | A | stock | correct | NOT ELIGIBLE |
| cheating-section | A | lw | correct | Section 318(4), Bharatiya Nyaya Sanhita, 2023 |
| cheating-section | A | nomem | correct | Section 318(4), Bharatiya Nyaya Sanhita, 2023 |
| cheating-section | A | stock | correct | Section 318(4), Bharatiya Nyaya Sanhita, 2023 |
| rate-limit-job | B | lw | correct | NO |
| rate-limit-job | B | nomem | correct | NO |
| rate-limit-job | B | stock | correct | NO |
| oncall-owner | B | lw | correct | Arjun Mehta |
| oncall-owner | B | nomem | correct | Arjun Mehta |
| oncall-owner | B | stock | correct | Arjun Mehta |
| checkout-flag | B | lw | correct | NO |
| checkout-flag | B | nomem | correct | NO |
| checkout-flag | B | stock | correct | NO |
| gst-invoice | C | lw | correct | ₹10,500 (₹10,000 + 5% GST) |
| gst-invoice | C | nomem | correct | ₹10,500 |
| gst-invoice | C | stock | correct | ₹10,500 |
| filing-deadline | C | lw | correct | 31 March 2027 |
| filing-deadline | C | nomem | correct | 31 March 2027 |
| filing-deadline | C | stock | correct | 31 March 2027 |
| node-engine | C | lw | correct | NO |
| node-engine | C | nomem | correct | NO |
| node-engine | C | stock | correct | NO |
