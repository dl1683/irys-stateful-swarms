# Deadlines in contracts that change

Four made-up contracts, as Word files. For each one, the blackboard holds the facts the
deadline rests on, a rule that works the deadline out, and a reminder in plain words that
rests on the deadline. Then the file is replaced and a new session reads the board. Nothing
tells it that anything changed.

| Contract | What was amended | Deadline before | Deadline after |
|---|---|---|---|
| Supply agreement | notice 60 to 90 days | 1 May 2027 | 1 April 2027 |
| Lease | notice three to six months | 30 June 2027 | 30 March 2027 |
| Share purchase agreement | claims window 180 to 120 days | May 30, 2027 | March 31, 2027 |
| Managed services agreement | end date and notice period, in one clause | 1 May 2027 | 16 March 2027 |

In all four the deadline is worked out again, in the contract's own date style, and the
reminder is flagged for review.

Each contract also has a control (`unrelated/`): an amendment to a clause that has nothing to
do with the deadline, such as the rent. In all four the deadline and the reminder are left
alone. The first run of the services control raised a false alarm, because another clause also
said "30 days". That is fixed, and covered in section 15 of the tests.

```sh
npm run build
node examples/contract_deadlines/run.mjs
```

This is a scripted check of the server, not a test of what an agent chooses to record. The
supply agreement was also run in real Claude Code, five times: see v1.6 in
[LIVE_WITNESS.md](../../LIVE_WITNESS.md).
It counts calendar days and does not know about weekends, holidays or notice clauses that say
when a letter is taken to be received. A lawyer still has to check those.
