/**
 * Signal kinds shared by every project.
 *
 * A signal is a typed JSON value delivered to a live task from outside:
 * a person's decision, a webhook's result. Tasks and parked tools sleep on
 * one of a kind's keys and read the value after the wake. Values live in
 * the task record, so send references (IDs), not payloads, for anything
 * large. Nothing checks who sends a signal: authenticate senders in your
 * host before calling `harness.signal()`.
 */
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { defineSignal } from "@earendil-works/pi-durable";

/** A person's approval decision, delivered by whatever shows the question. */
export const Approval = defineSignal({
    name: "platform.approval",
    version: 1,
    schema: obj({ allow: bool(), note: opt(str()) }),
});

/** A generic job-completed webhook: `status` plus a reference to the details. */
export const JobDone = defineSignal({
    name: "platform.job-done",
    version: 1,
    schema: obj({ ok: bool(), reference: str() }),
});
