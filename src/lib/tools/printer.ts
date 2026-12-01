import { z } from "zod";
import { outsideCall } from "../call-via";
import { closePrinter, poolPrinters, PRINT_MAX_COPIES, printOn, requestPrinter } from "../mac-service/printers";
import { holdJob, jobReport } from "../mac-service/session-jobs";
import { assertHostPath } from "../uploads";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * Printers on a Mac's network (AFK-644), leased from the Mac service as
 * simulators are (`mac-service/printers.ts`). A session never runs `lp` or
 * opens a socket to a printer itself: it leases one, prints through the Mac
 * that reaches it, and gives it back.
 */
export function printerTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "open_printer",
      "Lease a printer on the network of one of afk's Macs, so you can print on it with print_on; never run `lp` or write to a printer's socket yourself. Name it with `printer`, or leave it out where the pool has only one; with no printer named and several in the pool, the answer lists them. The lease is yours alone until you close it or your session ends (a rest or a park gives it back). While another session holds it the call blocks, up to 20 minutes, then hands back a job to wait on with mac_job; a printer no Mac reaches, or one that serves another client, is refused at once, and the refusal lists the printers that serve yours. The answer shows how the printer takes prints: `lp` (through CUPS, which renders text, PDF and images for it) and/or `raw` (bytes straight to the socket, for ESC/POS).",
      { printer: z.string().min(1).max(200).optional().describe("The printer's name, as the Macs card shows it") },
      async ({ printer }) => {
        const job = await outsideCall(() => requestPrinter(sessionId, printer));
        const held = (await holdJob(job.id)) ?? job;
        if (held.state === "queued") {
          return JSON.stringify({
            ...(await jobReport(held)),
            note: "Another session holds this printer. Call mac_job with this job to keep waiting; it is on the Macs card in Settings meanwhile.",
          });
        }
        return JSON.stringify(await jobReport(held));
      },
    ),
    defTool(
      "print_on",
      "Print on a printer you leased with open_printer (your newest unless `lease` is named), through the Mac that reaches it. Give `text` (printed as plain text: a test receipt) or `path` (a file on this machine: a PDF, an image, or the bytes for a raw print), not both. By default it goes through CUPS (`lp`) where the printer takes that; `raw: true` sends the bytes unchanged to the printer socket, for ESC/POS. The answer has CUPS's request id, or the bytes sent. Every print is real paper: print what the work needs and no more.",
      {
        lease: z.string().min(1).max(100).optional().describe("The lease open_printer returned"),
        text: z.string().min(1).max(200_000).optional(),
        path: z.string().min(1).max(4096).optional().describe("An absolute path to a file to print"),
        raw: z.boolean().optional().describe("true: send the bytes raw to the printer's socket (port 9100)"),
        title: z.string().min(1).max(200).optional().describe("The job's name in the printer's queue"),
        copies: z.number().int().min(1).max(PRINT_MAX_COPIES).optional(),
      },
      async (args) => {
        if (args.path !== undefined) assertHostPath(sessionId, args.path);
        return JSON.stringify(await printOn(sessionId, args));
      },
    ),
    defTool(
      "close_printer",
      "Give back a printer lease, so the next session in line gets it. Without `lease`, every printer you hold or wait for.",
      { lease: z.string().min(1).max(100).optional().describe("The lease open_printer returned") },
      async ({ lease }) => {
        const closed = await closePrinter(sessionId, lease);
        return JSON.stringify(closed.length > 0 ? { closed } : { closed: [], note: "you hold no printer", printers: await poolPrinters(sessionId) });
      },
    ),
  ];
}
