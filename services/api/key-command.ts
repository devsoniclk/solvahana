import { mkdir, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { uuid } from "../../packages/core/index.js";
import type { Database } from "./database.js";
import {
  changeCredential,
  listCredentials,
  roles,
  type Delivery,
} from "./credentials.js";

const args = z.union([
  z.tuple([z.literal("list")]),
  z.tuple([
    z.literal("issue"),
    uuid,
    z.enum(
      Object.keys(roles) as [keyof typeof roles, ...(keyof typeof roles)[]],
    ),
  ]),
  z.tuple([
    z.enum(["rotate", "revoke"]),
    uuid,
    uuid,
    z
      .string()
      .regex(/^[1-9][0-9]{0,8}$/)
      .transform(Number),
  ]),
]);

async function saveSecret(data: Delivery, directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, randomUUID() + ".json");
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(data, null, 2) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  return path;
}

export async function keyCommand(
  db: Database,
  input: string[],
  directory = ".local/issued",
) {
  const command = args.parse(input);
  if (command[0] === "list") return listCredentials(db);
  const change =
    command[0] === "issue"
      ? { action: command[0], tenant: command[1], role: command[2] }
      : {
          action: command[0],
          tenant: command[1],
          id: command[2],
          generation: command[3],
        };
  let output: string | undefined;
  const result = await changeCredential(db, change, async (data) => {
    output = await saveSecret(data, directory);
  });
  return { ...result, output };
}
