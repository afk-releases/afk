import { makeJourneyRecordings } from "../journey-recordings";
import { connection } from "./connection";

/** `makeJourneyRecordings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeyRecordingsArea = makeJourneyRecordings(connection.db);

export const {
  markJourneysChanged,
  openRecordings,
  startRecording,
  startTodoRecording,
  placeRecording,
  queueTodoRecordings,
  todoRecordingsOf,
  carryTodoRecordings,
  requeueRecording,
  endRecording,
  journeysLastRecorded,
  recordingsOf,
  failedRecordingsSince,
  getRecording,
  recordingClipsDue,
  recordingClipDeleted,
} = journeyRecordingsArea;
