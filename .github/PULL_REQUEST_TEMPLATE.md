## Summary
<!-- One focused idea per PR. What changes and why does it generalize across domains? -->

## Related Eval Log / Issue
<!-- Link your personal `Eval log: <your-handle>` issue or bug issue showing real MCP usage / motivation. -->
- Eval log / issue: #

## Falsification & Scope Check
- **What result would show this change is wrong or unnecessary?**
- [ ] Keeps the Blackboard MCP surface minimal and domain-agnostic (no domain scaffolding, no outbound LLM calls inside the MCP server).
- [ ] Respects the scope boundary with `Latent-Space-Reasoning` (does not duplicate corpus indexing, file watching, or multimodal parsing).
- [ ] Contains no private paths, corpora, credentials, or `.blackboard/` scratch files.

## Verification
<!-- Paste the exact commands you ran and their results. -->
```bash
# e.g.
# cd packages/blackboard-mcp && npm ci && npm run build && npm test
# python -m pytest tests -q
```
