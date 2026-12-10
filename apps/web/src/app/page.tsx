"use client";

import { useEffect, useState } from "react";
import { AuthForm } from "@/components/AuthForm";
import { Workspace } from "@/components/Workspace";
import { api } from "@/lib/api";

export default function Home() {
  const [email, setEmail] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    api<{ user: { email: string } }>("/auth/me")
      .then((r) => setEmail(r.user.email))
      .catch(() => setEmail(null))
      .finally(() => setChecked(true));
  }, []);

  if (!checked) return <main className="p-8 text-stone-500">Loading…</main>;
  if (!email) return <AuthForm onDone={setEmail} />;
  return <Workspace email={email} onSignedOut={() => setEmail(null)} />;
}
