
# DPDP: India's data protection law, notice review (10 tasks, 130 criteria)

The first Indian-law task family for irys. Each task gives the swarm one privacy notice of an Indian consumer
business and asks for a readiness memo under the Digital Personal Data Protection Act, 2023 and the DPDP
Rules, 2025 (G.S.R. 846(E), 13 Nov 2025). Most duties in those Rules apply from 13 May 2027, so this is a live
question for every Indian app today.

- **Documents:** 10 synthetic notices written for this set (no real company text), modelled on common patterns
  in Indian startup notices: copied foreign templates, "by using our app you agree", email-only withdrawal.
- **Criteria:** 13 binary criteria per task (130 in all), one per question in the instructions, each tied to the
  section or rule it rests on (`cited_authority`). The label behind each criterion was set by a person reading
  the notice; they are not lawyer-validated.
- **Format:** standard irys tasks (`task.json` + `source_documents/`) with the built-in `llm_judge` scorer.
  The runner already hides `criteria` from generation.

## Run
```bash
export GEMINI_API_KEY=...          # or another provider supported by src/providers
python -m src.cli batch benchmarks/dpdp/manifest.json -o results/dpdp -j 4
python -m src.cli score results/dpdp --manifest benchmarks/dpdp/manifest.json
```

## Reference points (same 130 labels, answers as Yes/No per question)
| Reader | Agreement with labels | Notes |
|---|---|---|
| Rule-based reader (Sahmati 1.3, MIT) | 127/130 | Tuned on this set after a blind 116/130, so a ceiling, not a fair rival |
| A general legal-AI yes/no review | 114/130 | One pass, no structured state |

The open question this family asks: does a coordinated swarm with typed provenance reach the rule-based
ceiling on clear-cut items while also explaining the hard ones (purpose-to-data mapping, withdrawal routes,
grievance timelines) in the memo? Results from irys runs belong in the table above.

Source of the notices and labels: [Sahmati](https://github.com/swaritbkp/sahmati) (MIT), `eval/seeds/`.
Regenerate with `python -m sahmati swarm-bench --out benchmarks/dpdp`. Not legal advice.
