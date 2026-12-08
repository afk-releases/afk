/**
 * How far a start's last ask for its pod got before its runner's hello
 * (AFK-13385), for the words of a start whose runner stays silent: whether
 * its cell's reports listed its Sandbox and on which node, whether its
 * runner asked for its boot, and whether the hub handed the boot over,
 * refused it, or held it for its gateway's route. Each ask makes its own,
 * so a re-asked start says what its last pod did, never its first, and a
 * late trade of an earlier ticket writes to the trail it was issued with.
 */
export class BootTrail {
  private readonly askedAt = Date.now();
  /** Whether its gateway's route still holds its boot back, until its ticket's hold says it lifted. */
  private held = true;
  private listed: "never" | "now" | "gone" = "never";
  private node: string | null = null;
  private triedAt: number | null = null;
  private handedAt: number | null = null;
  private refusal: string | null = null;

  /** A report of its own cell: its Sandbox as listed there, absent where it isn't. */
  report(sandbox: { node?: string | null } | undefined): void {
    if (sandbox) {
      this.listed = "now";
      this.node = sandbox.node ?? null;
    } else if (this.listed === "now") this.listed = "gone";
  }

  /** Its runner's first try at trading its boot ticket on this ask. */
  tried(now = Date.now()): void {
    this.triedAt ??= now;
  }

  /** The hub handed its runner the boot. */
  handed(now = Date.now()): void {
    this.tried(now);
    this.handedAt ??= now;
  }

  /** Its ticket's hold lifted (`kept.held` in pod-boot.ts): its gateway carries its route, or gave up waiting. */
  released(): void {
    this.held = false;
  }

  /** A trade that reached the hub and was refused, in the hub's words. */
  refused(why: string, now = Date.now()): void {
    this.tried(now);
    this.refusal = why;
  }

  /** The furthest it got, said after "did not say hello": the boot handed over, refused or held, or where its pod stood. */
  words(cellName: string): string {
    return this.triedAt === null ? this.podWords(cellName) : this.bootWords(cellName, this.triedAt);
  }

  /** Where its pod stood, its runner never having asked for its boot. */
  private podWords(cellName: string): string {
    if (this.listed === "never") return `no report from ${cellName} listed its Sandbox`;
    const where = this.listed === "gone" ? `its Sandbox had left the reports from ${cellName}` : this.node ? `its pod was on node ${this.node}` : "its pod had no node";
    return `${where}, and its runner never asked for its boot`;
  }

  /** What became of its runner's ask for its boot, first made at `triedAt`. */
  private bootWords(cellName: string, triedAt: number): string {
    const after = (at: number) => `${Math.max(0, Math.round((at - this.askedAt) / 1000))} s after its pod was asked for`;
    if (this.handedAt !== null) return `its runner took its boot ${after(this.handedAt)} and said nothing after`;
    const asked = `its runner asked for its boot ${after(triedAt)}`;
    if (this.refusal !== null) return `${asked} and was refused (${this.refusal})`;
    return this.held ? `${asked}, but the gateway in ${cellName} never carried its route` : `${asked} and never took it`;
  }
}
