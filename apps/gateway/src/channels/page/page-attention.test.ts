// Attention keeps approvals usable alongside expired questions and corrupt choices (evo-0b).
import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { readAttention } from "./page-attention";

test("only live requests appear, with the original question and safe choices", async () => {
  const db = await openDb(":memory:");
  try {
    const prompt = "Which one?".repeat(10);
    await db.database.run(`INSERT INTO ha_tasks (id,project,request_key,objective,constraints,acceptance,state,created_at)
      VALUES ('t','','k','demo','[]','[]','waiting_user',0)`);
    await db.database.run(`INSERT INTO ha_requests
      (id,task,kind,task_revision,tool,input_redacted,action_digest,spoken_prompt,expires_at,created_at) VALUES
      ('expired','t','question',1,NULL,'[]','d','Old?',10,1),
      ('bad','t','question',2,NULL,'[','d','Broken?',11,2),
      ('q','t','question',3,NULL,'["A","B"]','d',?,11,3),
      ('a','t','approval',4,'Bash','{"command":"bun test"}','d','Allow?',11,4)`, prompt);
    const { requests } = await readAttention(db.database, 10);
    expect(requests).toMatchObject([
      { id: "bad", summary: "Broken?", options: [] },
      { id: "q", summary: `${prompt.slice(0, 79)}…`, prompt, schema: "choice.v1", options: ["A", "B"] },
      { id: "a", summary: "bun test" },
    ]);
    expect(requests[2]).not.toHaveProperty("prompt");
  } finally {
    await db.close();
  }
});
