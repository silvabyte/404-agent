/** How git is run on 404-agent's own repos, whatever the person's settings are. */

/**
 * No programs of theirs, and files byte for byte: Git for Windows turns line ends into CRLF unless told not to, and undo
 * would write that to the unit. File names as they are too: they're compared with keys, and git escapes any that aren't ASCII.
 */
export const GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", "-c", "core.quotePath=false"];
