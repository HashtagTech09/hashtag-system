// PhoneEntry after the verify-whatsapp-otp response change: the account lookup now comes from
// the server with a parent token, and every function that acts for a student gets the token.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const invoke = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: (...args: unknown[]) => invoke(...args) },
    from: () => {
      throw new Error("PhoneEntry must not query tables with the anon key");
    },
  },
}));

import PhoneEntry, { resolveVerifiedAccount } from "@/components/register/PhoneEntry";
import { clearParentSession, getParentToken, withParentToken } from "@/lib/parentSession";

// input-otp measures itself; jsdom has no ResizeObserver.
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

beforeEach(() => {
  invoke.mockReset();
  clearParentSession();
});

describe("resolveVerifiedAccount", () => {
  it("existing family: hands over the user and students and keeps the token", () => {
    const onUserResolved = vi.fn();
    const onNewUser = vi.fn();
    resolveVerifiedAccount(
      { parent_token: "tkn", phone: "9876543210", account: { kind: "user", user: { id: 10 }, students: [{ id: 1 }] } },
      "9876543210",
      { onUserResolved, onNewUser },
    );
    expect(onUserResolved).toHaveBeenCalledWith({ id: 10 }, [{ id: 1 }]);
    expect(onNewUser).not.toHaveBeenCalled();
    expect(getParentToken()).toBe("tkn");
  });

  it("new phone: goes to signup with the verified phone", () => {
    const onNewUser = vi.fn();
    resolveVerifiedAccount({ parent_token: "t", phone: "9000000001", account: { kind: "new" } }, "9000000001", { onUserResolved: vi.fn(), onNewUser });
    expect(onNewUser).toHaveBeenCalledWith("9000000001");
  });

  it("unlinked student phone: neither path (studio must relink)", () => {
    const onUserResolved = vi.fn();
    const onNewUser = vi.fn();
    resolveVerifiedAccount({ parent_token: "t", account: { kind: "unlinked" } }, "9000000001", { onUserResolved, onNewUser });
    expect(onUserResolved).not.toHaveBeenCalled();
    expect(onNewUser).not.toHaveBeenCalled();
  });

  it("a reply with no account (old server) never creates a second account", () => {
    const onNewUser = vi.fn();
    resolveVerifiedAccount({ success: true } as any, "9876543210", { onUserResolved: vi.fn(), onNewUser });
    expect(onNewUser).not.toHaveBeenCalled();
  });
});

describe("PhoneEntry end to end (functions mocked)", () => {
  it("sends, verifies and resolves the account without reading tables", async () => {
    invoke.mockImplementation(async (name: string) => {
      if (name === "send-whatsapp-otp") return { data: { success: true }, error: null };
      if (name === "verify-whatsapp-otp") {
        return { data: { success: true, phone: "9876543210", parent_token: "srv-token", account: { kind: "user", user: { id: 10 }, students: [] } }, error: null };
      }
      throw new Error(`unexpected ${name}`);
    });
    const onUserResolved = vi.fn();
    render(<PhoneEntry onUserResolved={onUserResolved} onNewUser={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText("10-digit phone number"), { target: { value: "+91 98765 43210" } });
    fireEvent.click(screen.getByRole("button", { name: "Send OTP" }));
    await screen.findByText("Enter OTP");
    expect(invoke).toHaveBeenCalledWith("send-whatsapp-otp", { body: { phone: "9876543210" } });

    const otpInput = document.querySelector("input[autocomplete='one-time-code'], input[data-input-otp]") as HTMLInputElement;
    fireEvent.change(otpInput, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /Verify/ }));

    await waitFor(() => expect(onUserResolved).toHaveBeenCalledWith({ id: 10 }, []));
    expect(invoke).toHaveBeenCalledWith("verify-whatsapp-otp", { body: { phone: "9876543210", otp: "123456" } });
    expect(getParentToken()).toBe("srv-token");
  });
});

describe("parent token on outgoing calls", () => {
  it("is added when present and absent otherwise", () => {
    expect(withParentToken({ a: 1 })).toEqual({ a: 1 });
    resolveVerifiedAccount({ parent_token: "abc", account: { kind: "new" } }, "9876543210", { onUserResolved: vi.fn(), onNewUser: vi.fn() });
    expect(withParentToken({ a: 1 })).toEqual({ a: 1, parent_token: "abc" });
  });
});
