import type { Desk } from "./desk";
import { type Edition, runEdition } from "./almanac";
import { runWireEdition } from "./wire";
import { runSportsEdition } from "./sports";
import { runAbbyEdition } from "./abby";
import { runErinReview, runErinColumn } from "./erin";

/**
 * A beat is one desk's whole shift: gather material, draft, and (if it files)
 * publish + record to memory — returning the filed `Edition`, or `null` to stand
 * down. `Desk.tick()` looks the beat up by seed id and runs it, so the engine
 * stays generic and each desk's bespoke pipeline lives in its own module.
 */
export type Beat = (agent: Desk) => Promise<Edition | null>;

/** Registry keyed by seed id (the `authors/<id>` folder name in the content repo). */
export const BEATS: Record<string, Beat> = {
  "the-almanac": (agent) => runEdition(agent), // two-model: reporter → editor
  "the-wire": (agent) => runWireEdition(agent), // single-model HN digest
  "the-press-box": (agent) => runSportsEdition(agent), // single-model Columbus sports
  "ask-abby": (agent) => runAbbyEdition(agent), // answers the question queue
  // The Editor's Desk: try to review the most-recent unreviewed post; if the
  // review queue is empty, fall back to a (guarded) signed column.
  "erin-the-editor": async (agent) => (await runErinReview(agent)) ?? runErinColumn(agent),
};
