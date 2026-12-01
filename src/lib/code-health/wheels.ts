/**
 * What the code-health reading runs lizard from (AFK-10364; Security
 * standard, Supply chain): lizard 1.26.1 and pygments, the one package it
 * imports at run time, vendored as the wheels PyPI publishes, under
 * `vendor/code-health/`. `wheels.test.ts` holds each file to the SHA-256
 * PyPI published for it, read from its JSON API on the day it was added,
 * and to an upload at least three days before that day, as pnpm's
 * `minimumReleaseAge` holds a package. pathspec, which lizard imports only
 * to read a .gitignore as it walks a directory, isn't vendored: the reading
 * names its files and walks none. A bump is a change the Supply chain
 * section reviews, with the script's `WHEELS` beside it.
 */

export interface VendoredWheel {
  file: string;
  project: string;
  version: string;
  /** The SHA-256 PyPI publishes for the file. */
  sha256: string;
  /** When PyPI says it was uploaded. */
  uploaded: string;
  /** The day it was added here. */
  added: string;
}

export const WHEELS_DIR = "vendor/code-health";

export const VENDORED_WHEELS: readonly VendoredWheel[] = [
  {
    file: "lizard-1.26.1-py2.py3-none-any.whl",
    project: "lizard",
    version: "1.26.1",
    sha256: "344e2bfb1b41d31207223ba844fac1f84da80053edf901b3df4ee051b152d0f5",
    uploaded: "2026-11-16T11:22:07Z",
    added: "2026-11-26",
  },
  {
    file: "pygments-2.21.0-py3-none-any.whl",
    project: "pygments",
    version: "2.21.0",
    sha256: "2363c69b61c4a97c838da3b130dcd6468f4848992b21a82f2a63ec34377137d9",
    uploaded: "2026-08-17T08:02:44Z",
    added: "2026-11-26",
  },
];
