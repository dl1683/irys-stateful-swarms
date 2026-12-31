# Datadog 10-K Strategic Analysis

## Task

Analyze how Datadog's strategic priorities shifted across seven annual 10-K filings, covering product strategy, go-to-market changes, risk factors, competitive positioning, and financial trajectory. The source set spans fiscal years 2019 through 2025.

The task used the same general-purpose coordination architecture as the other examples. No financial-domain module or task-specific extraction scaffold was added.

## Published result

| Measurement | Result |
| --- | --- |
| Status | Completed |
| Blackboard entries | 2,115 |
| Entry composition | 1,511 observations, 512 calculations, 41 analyses, 41 gaps, 10 strategies |
| Signals | 218 generated; 80 addressed, 55 open, 83 expired at the captured boundary |
| Iterations | 12 |
| Output | 12,657-word investment memo with more than 80 structured sections |

The system read the filings, built typed findings with source provenance, identified gaps, dispatched follow-up work, and synthesized the memo from the accumulated state. Open and expired signals remain visible in the snapshots rather than being rewritten into implied certainty.

## Why persistent board state matters

A long-context session can lose detail when earlier material is compacted or discarded. The blackboard stores observations, analyses, calculations, and gaps outside the conversation window. Workers can focus on bounded source regions while later analysis still has access to the complete provenance graph.

The [white paper](../../whitepaper.pdf) discusses this distinction between context as working memory and a blackboard as durable analytical state.

## Output highlights

The full output is in [`output.docx`](output.docx). It traces:

- product expansion from infrastructure monitoring into application performance, logs, synthetics, security, and related observability products;
- changes in competitive positioning across legacy tools, independent platforms, and cloud-provider offerings;
- movement from a predominantly high-velocity sales motion toward broader enterprise adoption;
- financial and research investment trends described in the filings; and
- changes in operational, platform, and competitive risk disclosures.

These points summarize the published artifact. The source-linked board entries provide the audit trail for each conclusion.

## Explore the reasoning trace

- [`swarm/blackboard_iter_0_seed.json`](swarm/blackboard_iter_0_seed.json): initial planning before detailed extraction.
- [`swarm/blackboard_iter_6_post_6.json`](swarm/blackboard_iter_6_post_6.json): intermediate extraction and analysis.
- [`swarm/blackboard_iter_12_supervisor_approved_0.json`](swarm/blackboard_iter_12_supervisor_approved_0.json): final captured board state.

Artifact dates, hashes, and reproduction notes are in [PROVENANCE.md](provenance/PROVENANCE.md).

## Scope of the example

This is a qualitative domain-transfer example, not a controlled benchmark comparison. Its purpose is to make the state-building process inspectable on public financial filings using the same architecture used for document-intensive legal tasks.
