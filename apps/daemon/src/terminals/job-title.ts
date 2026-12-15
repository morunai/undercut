/**
 * Automatic titles of child terminals that do not follow short-lived jobs (`ls`, one `sleep 30` of a loop).
 *
 * - A job titles the terminal only once it has been the foreground job in two consecutive monitor samples (about
 *   3 s apart, so at least ~2 s). The shell's prompt title (`zsh — shop`) applies at once.
 * - A loop typed at the prompt (`while true; do node --test; sleep 30; done`) runs one job after the other without the
 *   shell returning to its prompt. Once a job comes back (a new process group with a title already seen since the
 *   shell left its prompt), the terminal is running a loop: its title stays that job's (the loop's head) until the
 *   shell is back at its prompt.
 */

export interface JobSample {
  /** The shell sits at its prompt (`title` is the prompt title). */
  atPrompt: boolean;
  /** jobTitle() of the sample. */
  title: string;
  /** Foreground process group (the job's identity). */
  pgid: number;
}

interface State {
  pgid?: number;
  title?: string;
  /** Consecutive samples of the current job. */
  count: number;
  /** Titles of the jobs seen since the shell left its prompt. */
  run: string[];
  /** The loop's title once one was detected. */
  loop?: string;
}

const MAX_RUN = 32;

export class JobTitles {
  private readonly states = new Map<string, State>();

  /** The title the terminal should show after this sample; undefined = keep the current one. */
  observe(id: string, sample: JobSample): string | undefined {
    if (sample.atPrompt) {
      this.states.delete(id);
      return sample.title;
    }
    let s = this.states.get(id);
    if (!s) {
      s = { count: 0, run: [] };
      this.states.set(id, s);
    }
    if (s.pgid === sample.pgid && s.title === sample.title) {
      s.count++;
    } else {
      // A new job. One that already ran since the prompt means a loop.
      if (s.loop === undefined && s.run.includes(sample.title)) s.loop = sample.title;
      if (s.run.at(-1) !== sample.title) s.run.push(sample.title);
      if (s.run.length > MAX_RUN) s.run.shift();
      s.pgid = sample.pgid;
      s.title = sample.title;
      s.count = 1;
    }
    if (s.loop !== undefined) return s.loop;
    return s.count >= 2 ? sample.title : undefined;
  }

  /** Forget terminals that are gone (or not sampled this pass). */
  retain(ids: Iterable<string>): void {
    const keep = new Set(ids);
    for (const id of this.states.keys()) if (!keep.has(id)) this.states.delete(id);
  }

  forget(id: string): void {
    this.states.delete(id);
  }
}
