"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { apiFetch, getStoredToken, setStoredToken } from "@/lib/api";

export default function ShareJoinPage() {
  const params = useParams<{ code: string }>();
  const router = useRouter();
  const [status, setStatus] = useState("Joining board...");

  useEffect(() => {
    async function join() {
      try {
        let token = getStoredToken();
        if (!token) {
          const guest = await apiFetch<{ token: string }>("/api/auth/guest", {
            method: "POST",
            body: JSON.stringify({ name: "Collaborator" }),
          });
          setStoredToken(guest.token);
          token = guest.token;
        }
        const res = await apiFetch<{ boardId: string }>(
          `/api/share/${params.code}/join`,
          { method: "POST" },
          token
        );
        router.replace(`/board/${res.boardId}`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : "Failed to join share link");
      }
    }
    if (params.code) join();
  }, [params.code, router]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-700 text-sm">
      {status}
    </div>
  );
}
