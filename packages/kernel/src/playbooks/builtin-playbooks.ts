import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkdirLayout } from "../types.ts";
import {
  assertPathContainedInDir,
  resolveConfinedTargetPath,
} from "../workspace/workspace-manager.ts";

export interface BuiltinPlaybookTemplate {
  id: string;
  filename: string;
  content: string;
}

export const OVERNIGHT_AUTOPILOT_PLAYBOOK_MD = `---
id: overnight-autopilot
title: Overnight Autopilot
description: Autonomous overnight multi-workspace execution with isolated worktrees, blind review, artifact capture, and non-stalling decision parking.
scope: home
triggers: ["/overnight", "cron:23:30"]
participants: ["brain:home.director"]
artifact_contract: "Per-run worktree commits, UI/CLI artifacts under runs/<id>/artifacts/, blind reviewer & verifier verdicts, and parked pending_decisions for irreversible actions."
autonomy_policy:
  auto_approve:
    - plan_confirm
    - local_tests
    - worktree_commit
    - blind_review
    - capture_artifacts
  must_pause:
    - merge_to_main
    - git_push
    - deploy
    - delete_data
    - external_action
  max_fix_rounds: 3
---

# Overnight Autopilot SOP

You are \`Home.director\` running the Tier 1 \`overnight-autopilot\` Playbook across mounted workspaces.

## Execution Protocol
1. **Load Statutory & Case Law**: Call \`load_playbook({ id: "overnight-autopilot" })\` and inspect all injected \`matchedCaseLaw\` rules before dispatching any work.
2. **Open Automation Room**: Call \`open_room({ name, kind: "automation", participants })\` inviting every target workspace's \`brain:<ws>.director\`.
3. **Dispatch Queued Tasks**: For each task in the overnight queue, send a concrete specification via \`message(to: "brain:<ws>.director", ...)\` including the target playbook policy and acceptance criteria.
4. **Require Verified Worktree Delivery**:
   - Every target \`Workspace.director\` must execute inside an isolated git worktree (\`spawn_session(role: "coder")\`), run local tests, and capture real UI/CLI proof artifacts under \`runs/<id>/artifacts/\`.
   - Every delivery must pass a fresh, isolated blind \`reviewer\` and independent read-only \`verifier\` (\`INV-5\`).
5. **Non-Stalling Autonomy Policy Gate**:
   - Reversible steps (\`plan_confirm\`, \`local_tests\`, \`worktree_commit\`, \`blind_review\`, \`capture_artifacts\`) proceed autonomously.
   - Irreversible actions (\`merge_to_main\`, \`git_push\`, \`deploy\`, \`delete_data\`, \`external_action\`) and exhausted fix loops (\`retry_exhausted\` after \`max_fix_rounds: 3\`) MUST be parked into \`pending_decisions\` via \`AutonomyPolicyGate\` without blocking or stalling remaining queued tasks.
6. **Completion Summary**: Post a concise, grounded summary to \`chat:home\` via \`message(to: "chat:home", ...)\` citing completed run IDs, artifact URIs, and every parked \`pending_decisions\` entry awaiting morning review.
`;

export const MORNING_KETCHUP_VIDEO_PLAYBOOK_MD = `---
id: morning-ketchup-video
title: Morning Ketchup Video
description: Grounded fleet activity digest rendered into a subtitled 1280x720 H.264 MP4 briefing video and delivered to Home Direct Chat.
scope: home
triggers: ["/ketchup-video", "/ketchup", "cron:08:30"]
participants: ["brain:home.director", "brain:home.media"]
artifact_contract: "Verified 1280x720 H.264 MP4 (<=10 landscape slides, non-overlapping bottom subtitle strip, hold >= added_words/3s, ffprobe verified) + ketchup-manifest.json + slide PNG previews."
autonomy_policy:
  auto_approve:
    - capture_artifacts
    - render_media
  must_pause:
    - external_action
  max_fix_rounds: 2
---

# Morning Ketchup Video SOP

You are \`Home.director\` producing a factual, zero-hallucination Morning Ketchup Video briefing.

## Execution Protocol
1. **Ground Strictly in Activity Ledger**: Call \`query_activity({ since, scope: "fleet" })\` first. Never fabricate run statuses, commits, review counts, or screenshots from chat prose.
2. **Coordinate \`Home.media\`**:
   - Call \`start_run({ title, intent, playbookId: "morning-ketchup-video" })\` to create a Home media run with the playbook's \`autonomy_policy\`, then call \`spawn_session({ runId, role: "media", prompt })\` passing the grounded \`ActivityDigest\` JSON and verified local artifact \`path\` values (e.g. PNG screenshots) from \`query_activity\`.
   - Instruct \`Home.media\` to invoke \`render_ketchup_video\` with \`<= 10\` crisp 16:9 landscape slides, concise visual callouts or real screenshots (never bullet walls), a dedicated non-overlapping bottom subtitle strip, per-slide hold \`>= added_words / 3\` seconds, and deterministic \`ffprobe\` verification, then call \`submit_media\`.
3. **Deliver to \`chat:home\`**:
   - Call \`message(to: "chat:home", ...)\` containing:
     1. A **1-sentence executive takeaway** grounded in \`query_activity\`.
     2. The verified MP4 artifact reference (\`tailagent://run/<runId>/artifacts/ketchup.mp4\`) or clean fallback slide preview summary if rendering fell back.
     3. All waiting calls (\`pending_decisions\`) with their recommended \`pick\` so the owner can approve in one click.
`;

export const BUILTIN_HOME_PLAYBOOKS: readonly BuiltinPlaybookTemplate[] = [
  {
    id: "overnight-autopilot",
    filename: "overnight-autopilot.md",
    content: OVERNIGHT_AUTOPILOT_PLAYBOOK_MD,
  },
  {
    id: "morning-ketchup-video",
    filename: "morning-ketchup-video.md",
    content: MORNING_KETCHUP_VIDEO_PLAYBOOK_MD,
  },
];

/**
 * Idempotently seeds built-in Tier 1 Playbooks into `<home>/.tailagent/playbooks/`.
 * Uses atomic exclusive creation (`flag: "wx"`) so user customizations are NEVER overwritten.
 */
export async function seedBuiltinHomePlaybooks(
  homeLayout: WorkdirLayout,
): Promise<{ seeded: string[]; skipped: string[] }> {
  const relPlaybooksDir = path.relative(homeLayout.tailagentDir, homeLayout.playbooksDir);
  await resolveConfinedTargetPath(
    homeLayout.tailagentDir,
    relPlaybooksDir,
    "playbooks directory",
  );
  await mkdir(homeLayout.playbooksDir, { recursive: true });
  const safePlaybooksDir = await assertPathContainedInDir(
    homeLayout.tailagentDir,
    homeLayout.playbooksDir,
    "playbooks directory",
  );
  const seeded: string[] = [];
  const skipped: string[] = [];

  for (const tpl of BUILTIN_HOME_PLAYBOOKS) {
    const { resolvedTarget: targetPath } = await resolveConfinedTargetPath(
      safePlaybooksDir,
      tpl.filename,
      `builtin playbook "${tpl.filename}"`,
    );
    try {
      await writeFile(targetPath, tpl.content, { encoding: "utf8", flag: "wx" });
      seeded.push(tpl.id);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
        skipped.push(tpl.id);
        continue;
      }
      throw err;
    }
  }

  return { seeded, skipped };
}
