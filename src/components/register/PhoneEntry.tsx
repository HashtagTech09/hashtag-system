import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Badge } from "@/components/ui/badge";
import { setParentSession } from "@/lib/parentSession";
import { getFunctionErrorMessage } from "@/lib/functionErrors";

interface PhoneEntryProps {
  /** Called when an existing user is found. `students` is the full list under that user (can be empty). */
  onUserResolved: (user: any, students: any[]) => void;
  /** Called when the phone number is not in the system yet. */
  onNewUser: (phone: string) => void;
}

/**
 * verify-whatsapp-otp checks the code and, for that phone only, returns the account lookup
 * that used to run here with the anon key, plus a parent session token (Phase 0, gap 3).
 * Exported for tests.
 */
export function resolveVerifiedAccount(
  data: { parent_token?: string; phone?: string; account?: { kind: string; user?: any; students?: any[] } },
  enteredPhone: string,
  handlers: Pick<PhoneEntryProps, "onUserResolved" | "onNewUser">,
) {
  const phone = data.phone || enteredPhone;
  if (data.parent_token) setParentSession(data.parent_token, phone);
  const account = data.account;
  if (account?.kind === "user" && account.user) {
    handlers.onUserResolved(account.user, account.students || []);
    return;
  }
  if (account?.kind === "unlinked") {
    toast.error("This phone is on a student record but is not linked to a login user yet. Please ask the studio to relink the student phone.");
    return;
  }
  if (account?.kind === "new") {
    handlers.onNewUser(phone);
    return;
  }
  // No lookup in the reply (server and page out of step). Never guess "new": that would
  // create a second account for an existing family.
  toast.error("Could not load your account. Please refresh the page and try again.");
}

export default function PhoneEntry({ onUserResolved, onNewUser }: PhoneEntryProps) {
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otp, setOtp] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [testOtp, setTestOtp] = useState<string | null>(null);
  const [cleanedPhone, setCleanedPhone] = useState("");

  const handleSendOtp = async () => {
    const cleaned = phone.replace(/\D/g, "");
    if (cleaned.length < 10) {
      toast.error("Enter a valid 10-digit phone number");
      return;
    }
    const searchPhone = cleaned.length === 10 ? cleaned : cleaned.slice(-10);
    setCleanedPhone(searchPhone);
    setLoading(true);

    try {
      const { data, error } = await supabase.functions.invoke("send-whatsapp-otp", {
        body: { phone: searchPhone },
      });

      if (error || !data?.success) {
        toast.error(data?.error || (error ? await getFunctionErrorMessage(error, "Failed to send OTP") : "Failed to send OTP"));
        return;
      }

      if (data?.test_mode && data?.test_otp) {
        setTestOtp(data.test_otp);
      }

      setOtpSent(true);
      toast.success("OTP sent to your WhatsApp");
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async () => {
    if (otp.length !== 6) {
      toast.error("Enter the 6-digit OTP");
      return;
    }

    setVerifying(true);
    try {
      const { data, error } = await supabase.functions.invoke("verify-whatsapp-otp", {
        body: { phone: cleanedPhone, otp },
      });

      if (error || !data?.success) {
        toast.error(data?.error || (error ? await getFunctionErrorMessage(error, "Invalid OTP") : "Invalid OTP"));
        return;
      }

      resolveVerifiedAccount(data, cleanedPhone, { onUserResolved, onNewUser });
    } finally {
      setVerifying(false);
    }
  };

  if (otpSent) {
    return (
      <div className="space-y-4">
        <div>
          <Label className="text-base">Enter OTP</Label>
          <p className="text-sm text-muted-foreground mt-1">
            We sent a 6-digit code to <span className="font-medium text-foreground">{cleanedPhone}</span> via WhatsApp
          </p>
        </div>

        {testOtp && (
          <div className="flex items-center gap-2 p-2 rounded-lg bg-warning/10 border border-warning/30">
            <Badge variant="secondary" className="bg-warning/20 text-warning text-xs">TEST MODE</Badge>
            <span className="text-sm font-mono text-warning">{testOtp}</span>
          </div>
        )}

        <div className="flex justify-center">
          <InputOTP maxLength={6} value={otp} onChange={setOtp}>
            <InputOTPGroup>
              <InputOTPSlot index={0} />
              <InputOTPSlot index={1} />
              <InputOTPSlot index={2} />
              <InputOTPSlot index={3} />
              <InputOTPSlot index={4} />
              <InputOTPSlot index={5} />
            </InputOTPGroup>
          </InputOTP>
        </div>

        <div className="flex gap-2">
          <Button variant="outline" onClick={() => { setOtpSent(false); setOtp(""); setTestOtp(null); }} className="flex-1">
            Change Number
          </Button>
          <Button onClick={handleVerifyOtp} disabled={verifying || otp.length !== 6} className="flex-1 gradient-primary">
            {verifying ? "Verifying..." : "Verify & Continue"}
          </Button>
        </div>

        <button
          onClick={handleSendOtp}
          className="text-sm text-muted-foreground hover:text-foreground underline mx-auto block"
        >
          Resend OTP
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <Label className="text-base">Log in to your account</Label>
        <p className="text-sm text-muted-foreground mt-1">
          One account per phone number — manage all your students from one login.
        </p>
      </div>
      <div className="flex gap-2">
        <Input
          type="tel"
          placeholder="10-digit phone number"
          value={phone}
          onChange={e => setPhone(e.target.value)}
          className="text-lg"
          maxLength={13}
          onKeyDown={e => e.key === "Enter" && handleSendOtp()}
        />
        <Button onClick={handleSendOtp} disabled={loading} className="gradient-primary shrink-0">
          {loading ? "Sending..." : "Send OTP"}
        </Button>
      </div>
    </div>
  );
}
