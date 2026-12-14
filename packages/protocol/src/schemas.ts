/**
 * Every JSON Schema file, keyed by file name, as data. Imported (not read from disk) so bundles and the
 * self-contained daemon binary carry them; test/schema.test.ts checks the list matches schema/.
 */
import agent from "../schema/agent.schema.json";
import api from "../schema/api.schema.json";
import device from "../schema/device.schema.json";
import event from "../schema/event.schema.json";
import lane from "../schema/lane.schema.json";
import permissionRequest from "../schema/permission-request.schema.json";
import project from "../schema/project.schema.json";
import session from "../schema/session.schema.json";
import state from "../schema/state.schema.json";
import statusline from "../schema/statusline.schema.json";
import thread from "../schema/thread.schema.json";
import transcript from "../schema/transcript.schema.json";

export const SCHEMAS: Readonly<Record<string, object>> = {
  "agent.schema.json": agent,
  "api.schema.json": api,
  "device.schema.json": device,
  "event.schema.json": event,
  "lane.schema.json": lane,
  "permission-request.schema.json": permissionRequest,
  "project.schema.json": project,
  "session.schema.json": session,
  "state.schema.json": state,
  "statusline.schema.json": statusline,
  "thread.schema.json": thread,
  "transcript.schema.json": transcript,
};
