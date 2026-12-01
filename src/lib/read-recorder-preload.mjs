import { isMainThread } from "node:worker_threads";
import { RECORD_ENV, RECORD_FILE_ENV, RECORD_ROOT_ENV, RECORD_THREAD_ENV, startRecording } from "./read-recorder.mts";

/**
 * The read recorder in a node child (AFK-11877): the test file's process puts
 * `--import` of this file in `NODE_OPTIONS`, so every node it starts records
 * its reads, its own script and the modules it loads as that test file's.
 * In a worker thread it records only where the recorder started the thread
 * (`RECORD_THREAD_ENV`), never in a library's own. A plain .mjs, since a
 * `.mts` preload changed how tsx loaded a child's modules, loading one twice
 * (AFK-11886).
 */
const ours = isMainThread || process.env[RECORD_THREAD_ENV] === "1";
delete process.env[RECORD_THREAD_ENV];
const dir = process.env[RECORD_ENV];
const file = process.env[RECORD_FILE_ENV];
const root = process.env[RECORD_ROOT_ENV];
if (ours && dir && file && root) startRecording({ root, dir, file, child: true });
