# Word pool curation

The word pool is the set of pairs (two-word phrases like `snake oil`) and seeds (3–5 letter
title words) that every Great Links puzzle is built from. The Backroom's AI author only ever
picks chains made of approved pairs, so the pool decides what puzzles can exist.

This guide is written for a Claude Code agent working in this repo, and works the same for a
person. **You** do the judging, in the session (or in subagents). `tools/pool.mjs` does the
deterministic work: it exports what needs judging, then validates and imports your answers.
It never calls an AI API, and nothing here uses the Netlify AI Gateway. That is reserved for
puzzle creation by editors in the Backroom.

## Files (the source of truth)

| File | What it holds |
| --- | --- |
| `tools/pairs.txt` | Approved pairs. One `word word` per line, lowercase, sorted, unique. |
| `tools/seeds.txt` | Approved seeds. One per line, uppercase, sorted, unique. |
| `tools/pair-ratings.tsv` | `phrase  familiarity  flags  model  rated`, tab separated, sorted by phrase. |
| `tools/proposals/pairs.tsv` | Candidate pairs awaiting review: `phrase  why  unlocks  model  proposed`. |
| `tools/proposals/seeds.tsv` | Candidate seeds awaiting review: `word  why  chains  model  proposed`. |
| `tools/pairs-rejected.txt`, `tools/seeds-rejected.txt` | Rejected candidates. They are never proposed again. |
| `tools/.work/` | Scratch exports and your output files. Gitignored. |

On deploy, the Backroom mirrors these files into its database: an item in `pairs.txt` or
`seeds.txt` is approved, every other row in the tables becomes rejected (kept, not deleted),
and familiarity, flags and rating dates come from `pair-ratings.tsv`. Editors see the pool
read-only on the Word pool page.

## Rules

- **Never add a pair to `pairs.txt` or a seed to `seeds.txt` by hand.** Everything goes
  through `expand … import` (which validates it) and then `accept` (after a review). To add a
  pair you thought of yourself, put it in an `expand pairs` output file like any other
  proposal. Do not invent pairs into `pairs.txt` directly.
- A pair is an everyday two-word phrase or compound that an ordinary adult says or reads
  without thinking twice (`hot dog`, `field trip`, `over board`). Not merely grammatical
  (`big dog`), not obscure, technical, archaic, regional or slangy, no brand names, nothing
  crude, offensive or grim. **No slurs, ever.** Proposing nothing beats proposing a weak pair.
- A seed is a well-known everyday word a ten-year-old would recognise. Base forms only (no
  plain plurals or -ED/-ING forms unless common in their own right), no proper nouns,
  abbreviations, archaic or dialect words (`words.txt` is a 1934 dictionary full of them),
  nothing crude or grim.
- Rate honestly. A rating describes how familiar the phrase is, not whether it is useful.
- Only the human owner decides what is accepted. As an agent, export, judge, import and
  show the review; accept or reject only when the owner tells you which items.

## Familiarity rubric

```
5  everyone says or hears it all the time ("hot dog", "time out")
4  common; nobody hesitates ("snake oil")
3  known but a little niche
2  many people would not get it
1  very few people know it, or it is not really a phrase
```

Flags (zero or more, comma separated, no spaces): `obscure` (specialist or rare), `regional`
(mainly one country or region), `offensive` (crude, a slur, or upsetting), `ambiguous` (the
two words do not clearly join into one phrase in a single obvious way), `brand` (a trade
name), `not_a_phrase` (just two words next to each other).

## Workflow

```
stats → expand (export, judge, import) → review → accept / reject → rate (export, judge, import) → commit → deploy syncs
```

### 1. See where the pool is thin

```bash
node tools/pool.mjs stats
```

Shows counts, ratings coverage, chains per length, seeds with no chains, and the five-word
supply (the scarce resource: a week needs 22 five-word holes).

### 2. Propose new pairs

```bash
node tools/pool.mjs expand pairs export                      # the 3 five-letter seeds with the fewest chains
node tools/pool.mjs expand pairs export --seed ALLOT --seed MOTOR --limit 100
node tools/pool.mjs expand pairs export --word snake --letter p   # phrases "snake p…"
```

This writes `tools/.work/expand-pairs.txt`: for each seed, the near misses (pairs that would
complete chains if approved, with how many) and the open slots (known words a new first or
last word could join). Read it, judge, and write `tools/.work/expand-pairs.out.tsv`, one
proposal per line, tab separated, no header needed:

```
line up	as in "get in line"; everyday
snake pit	a place full of snakes; common idiom
```

Then import. Anything that does not fit an exported near miss or slot, or is already
approved, rejected or proposed, is refused with a reason. Unlocks are computed by the engine
over all approved seeds.

```bash
node tools/pool.mjs expand pairs import tools/.work/expand-pairs.out.tsv --model "opus-5.5 via claude code"
```

### 3. Propose new seeds

```bash
node tools/pool.mjs expand seeds export --length 5 --limit 200
# judge tools/.work/expand-seeds.txt, write tools/.work/expand-seeds.out.tsv:  WORD<TAB>why
node tools/pool.mjs expand seeds import tools/.work/expand-seeds.out.tsv --model "claude-code"
```

Import checks the word is in `words.txt`, is 3 to 5 letters, is not a plain plural, is not
already known, and can make at least 2 chains from approved pairs.

### 4. Review, then accept or reject

```bash
node tools/pool.mjs review                    # both kinds, with what each would unlock now
node tools/pool.mjs accept "line up" CURB     # quote pairs; seeds are single words
node tools/pool.mjs reject "snake plant"
node tools/pool.mjs accept --all pairs        # or: --all seeds, --all
```

Accept moves proposals into `pairs.txt` / `seeds.txt` (sorted, unique). Reject moves them
into the rejected lists. Only proposals can be moved.

### 5. Rate pairs

```bash
node tools/pool.mjs rate export               # unrated approved pairs, batches of 150
node tools/pool.mjs rate export --all         # re-rate everything not rated today (resumable)
node tools/pool.mjs rate export --limit 600 --batch 150
```

This writes `tools/.work/rate-001.txt`, `rate-002.txt`, … and
`tools/.work/rate-instructions.txt` (rubric and format). For each batch file, write
`rate-NNN.out.tsv` next to it, one line per phrase:

```
hot dog	5
bush league	3	regional
```

`phrase<TAB>familiarity<TAB>flags`; flags may be left blank. Rate every phrase in the batch,
copy phrases exactly, and add nothing else. Then import:

```bash
node tools/pool.mjs rate import tools/.work/rate-*.out.tsv --model "fable-5.2 via claude code"
```

Import accepts a line only if the phrase is an approved pair from the exported set, the
familiarity is 1 to 5 and the flags come from the allowed set; everything else is listed as
rejected (exit code 2). It merges into `pair-ratings.tsv`, so you can import batch by batch
and stop at any time. `--model` is a plain provenance label stored in the `model` column
(default `claude-code`).

**Fanning out.** Batches are independent, so give each to a subagent: point it at
`tools/.work/rate-instructions.txt` and one `rate-NNN.txt`, tell it to write
`rate-NNN.out.tsv` and nothing else, and use a cheaper model for the subagents if you like
(e.g. Fable). Check each output by importing it; re-export to pick up anything missed
(`rate export` refuses while `.out.tsv` files remain; import or delete them, or pass
`--force`).

### 6. Commit and deploy

```bash
node tools/backroom-smoke.mjs                 # checks the files parse and mirror cleanly
node tools/pool.mjs clean                     # drop tools/.work
git add tools/pairs.txt tools/seeds.txt tools/pair-ratings.tsv tools/proposals tools/*-rejected.txt
```

Commit, and let the owner review and deploy. On the next deploy the Backroom picks up the
change automatically (the files are hashed; the database is synced once per change).

## Commands

```
node tools/pool.mjs stats
node tools/pool.mjs rate export [--unrated | --all] [--batch 150] [--limit N] [--out DIR]
node tools/pool.mjs rate import <file…> [--model LABEL]
node tools/pool.mjs expand pairs export [--seed X …] [--seeds N] [--word W --letter L] [--limit N]
node tools/pool.mjs expand pairs import <file> [--model LABEL]
node tools/pool.mjs expand seeds export [--length N] [--limit N]
node tools/pool.mjs expand seeds import <file> [--model LABEL]
node tools/pool.mjs review [pairs | seeds]
node tools/pool.mjs accept <item…> | --all [pairs | seeds]
node tools/pool.mjs reject <item…> | --all [pairs | seeds]
node tools/pool.mjs clean
```

`npm run pool -- <command>` works too.
