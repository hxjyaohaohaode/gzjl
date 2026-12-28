/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { Me } from "../api.js";
import { AnnualEntry } from "./Annual.js";

it("keeps the active timer fetcher when the annual entry mounts and the workspace invalidates it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = document.createElement("div");
  const root = createRoot(view);
  const me = {
    serverNow: Date.parse("2026-12-28T08:00:00Z"),
    user: { id: "u", membershipId: "self", organizationId: "org", timezone: "Asia/Shanghai" },
    permissions: [],
  } as unknown as Me;
  const queryKey = ["timer"];
  const fetchTimer = vi.fn(async () => ({ timer: { state: "running" } }));
  client.setQueryData(queryKey, { timer: null });
  const timer = new QueryObserver(client, { queryKey, queryFn: fetchTimer, staleTime: Infinity });
  const unsubscribe = timer.subscribe(() => undefined);
  try {
    for (const home of [false, true]) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <AnnualEntry me={me} home={home} />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      expect(view.querySelector(".annual-entry")).not.toBeNull();
      const before = fetchTimer.mock.calls.length;
      await act(async () => {
        await client.invalidateQueries({ queryKey }, { throwOnError: true });
      });
      expect(fetchTimer).toHaveBeenCalledTimes(before + 1);
      expect(timer.getCurrentResult().data).toEqual({ timer: { state: "running" } });
      expect(timer.getCurrentResult().isSuccess).toBe(true);
    }
    expect(fetchTimer).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    unsubscribe();
    client.clear();
    vi.unstubAllGlobals();
  }
});
