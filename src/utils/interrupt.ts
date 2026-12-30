import { SiloError } from './errors'
import { AsyncLocalStorage } from 'node:async_hooks'

/** Each interrupt's exit status: 128 plus the signal number, as a shell reports it. */
export const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const
export type InterruptSignal = keyof typeof INTERRUPT_EXIT_CODES

/** Signals that interrupt up, ci and down. Closing their terminal sends SIGHUP. */
export const LIFECYCLE_INTERRUPTS: readonly InterruptSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
/** `silo run` leaves SIGHUP at its default: silo exits and Janitor's watch drains the group. */
export const RUN_INTERRUPTS: readonly InterruptSignal[] = ['SIGINT', 'SIGTERM']

export const isInterruptSignal = (value: unknown): value is InterruptSignal =>
  typeof value === 'string' && Object.hasOwn(INTERRUPT_EXIT_CODES, value)

type InterruptionTarget = {
  storePath: string
  projectId: string
  generation: () => number
  revision: () => string
  record: (error: unknown) => void
}

export const interruption = (command: string, signal: InterruptSignal): SiloError =>
  new SiloError(
    `${command} interrupted by ${signal}; its ports and names stay reserved. Run silo status, then silo down.`,
    'INTERRUPTED',
    { details: { signal } },
  )

/** One signal owner spans preparation, owned commands and cleanup. */
export class OperationInterrupts {
  private static readonly scope = new AsyncLocalStorage<OperationInterrupts>()
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private target: InterruptionTarget | undefined
  private recordFailure: unknown
  private answered = false
  private readonly handlers: ReadonlyMap<InterruptSignal, () => void>

  constructor(
    private readonly command: string,
    signals: readonly InterruptSignal[],
  ) {
    this.handlers = new Map(signals.map((signal) => [signal, () => this.interrupt(signal)]))
    for (const [signal, handler] of this.handlers) process.on(signal, handler)
  }

  static current(): OperationInterrupts | undefined {
    return this.scope.getStore()
  }

  /** Runs work that an interrupt must not cut short, such as stopping a group whose deadline passed. */
  static outside<T>(work: () => T): T {
    return this.scope.exit(work)
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    return OperationInterrupts.scope.run(this, async () => {
      this.throwIfAborted()
      try {
        return await work()
      } finally {
        if (this.recordFailure !== undefined) this.throwIfAborted()
      }
    })
  }

  /** Reopens may refresh the recorder, but cannot retarget a command to a peer's generation. */
  recordWith(target: InterruptionTarget): void {
    const current = this.target
    if (
      current &&
      (current.storePath !== target.storePath ||
        current.projectId !== target.projectId ||
        current.generation() !== target.generation() ||
        current.revision() !== target.revision())
    )
      return
    this.target = target
    if (this.signal.aborted) this.recordInterruption()
  }

  private recordInterruption(): void {
    try {
      this.target?.record(this.signal.reason)
    } catch (error) {
      this.recordFailure = error
    }
  }

  throwIfAborted(): void {
    if (this.recordFailure !== undefined)
      throw new AggregateError(
        [this.signal.reason, this.recordFailure],
        'Interrupted operation could not record its problem',
      )
    this.signal.throwIfAborted()
  }

  private interrupt(signal: InterruptSignal): void {
    if (this.answered || this.signal.aborted) return
    this.controller.abort(interruption(this.command, signal))
    this.recordInterruption()
  }

  /** From here on a signal changes neither the answer being written nor the stored project. */
  answer(): void {
    this.answered = true
  }

  close(): void {
    for (const [signal, handler] of this.handlers) process.off(signal, handler)
  }
}

/** Internal deadlines may narrow the ambient operation, never replace it. */
export const operationSignal = (local?: AbortSignal): AbortSignal | undefined => {
  const ambient = OperationInterrupts.current()?.signal
  if (!ambient || ambient === local) return local ?? ambient
  return local ? AbortSignal.any([ambient, local]) : ambient
}
