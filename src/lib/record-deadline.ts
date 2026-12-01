/**
 * How long a person's request waits on a held repo's record read (AFK-9150):
 * well inside the door's cut, since the Push button and the Terminal open
 * each read it before they answer. A read past it counts as unread, which
 * both go on without: the push says what GitHub finds, and the checkout is
 * cut as the pins make it. A test may shorten it.
 */
export const RECORD_READ = { ms: 5_000 };

/** `read`, or a rejection once {@link RECORD_READ} has passed, whichever comes first. */
export function withinRecordRead<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the git of record didn't answer within ${RECORD_READ.ms} ms`)), RECORD_READ.ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
