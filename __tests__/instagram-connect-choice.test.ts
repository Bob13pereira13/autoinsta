import { describe, expect, it } from "vitest";
import { chooseAccountsToConnect } from "@/lib/instagram/connect-choice";

const set = (...ids: string[]) => new Set(ids);
const choose = (
  listed: string[],
  { here = set(), elsewhere = set(), previouslyListed = null as Set<string> | null } = {}
) => chooseAccountsToConnect({ listed, here, elsewhere, previouslyListed });

describe("which accounts a Unified login connects", () => {
  it("connects only what is new in Meta's list since the previous login: the accounts shared this time", () => {
    // primus3d_ and outlet were shared before ("Compartilhado anteriormente"); obrunoads is new.
    expect(choose(["primus", "obrunoads", "outlet"], { previouslyListed: set("primus", "outlet") })).toEqual({
      kind: "connect",
      accountIds: ["obrunoads"],
    });
    expect(choose(["a", "b", "c", "d"], { previouslyListed: set("a") })).toEqual({ kind: "connect", accountIds: ["b", "c", "d"] });
  });

  it("never offers or connects an account that belongs to another workspace", () => {
    expect(choose(["mine", "theirs"], { elsewhere: set("theirs"), previouslyListed: set() })).toEqual({
      kind: "connect",
      accountIds: ["mine"],
    });
    expect(choose(["a", "b", "theirs"], { elsewhere: set("theirs") })).toEqual({ kind: "choose", accountIds: ["a", "b"] });
    // Even when it is the new one.
    expect(choose(["old", "theirs"], { elsewhere: set("theirs"), previouslyListed: set("old") })).toEqual({
      kind: "choose",
      accountIds: ["old"],
    });
    expect(choose(["theirs", "also-theirs"], { elsewhere: set("theirs", "also-theirs") })).toEqual({ kind: "none" });
    expect(choose(["theirs"], { elsewhere: set("theirs") })).toEqual({ kind: "none" });
  });

  it("a single account in Meta's list is the one chosen", () => {
    expect(choose(["only"])).toEqual({ kind: "connect", accountIds: ["only"] });
  });

  it("nothing new and every account already here → reconnects them (renewed access)", () => {
    expect(choose(["a", "b"], { here: set("a", "b"), previouslyListed: set("a", "b") })).toEqual({
      kind: "connect",
      accountIds: ["a", "b"],
    });
  });

  it("asks when it cannot tell: no earlier list, or nothing new and accounts not connected here", () => {
    // First login through this portfolio since the list is kept.
    expect(choose(["a", "b"])).toEqual({ kind: "choose", accountIds: ["a", "b"] });
    // Re-sharing an account that was shared before: nothing new in the list.
    expect(choose(["a", "b"], { here: set("a"), previouslyListed: set("a", "b") })).toEqual({
      kind: "choose",
      accountIds: ["a", "b"],
    });
  });
});
