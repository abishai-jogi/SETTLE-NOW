import { useEffect, useState, useCallback } from "react";
import { hashPassword } from "./lib/auth.js";
import {
  loadBills,
  loadMembers,
  saveMembers,
  loadSavedUser,
  saveUser,
  clearUser,
  loadLedgers,
  createLedger,
  joinLedger,
  getLedgerMembers,
  syncRoom,
  roomCacheChanged,
  deleteLedger,
  account, logout, signedIn, rememberedUser, restoreAccount, watchAccountChange,
  reconcileLedgersWithServer,
  isLocalAccount,
} from "./lib/storage.js";
import AuthScreen from "./components/AuthScreen.jsx";
import LedgerSelection from "./components/LedgerSelection.jsx";
import ChatScreen from "./components/ChatScreen.jsx";
import MonthlyTotals from "./components/MonthlyTotals.jsx";
import MonthlyHistory from "./components/MonthlyHistory.jsx";

export default function App() {
  const [restoring, setRestoring] = useState(() => Boolean(rememberedUser()));
  const [retrySession,setRetrySession] = useState(0);
  const [unavailable,setUnavailable] = useState(false);
  const [members, setMembers] = useState(loadMembers);
  const [userId, setUserId] = useState(() => {
    const id = loadSavedUser();
    if (rememberedUser()) return null;
    return id && loadMembers().some(m => m.id === id && (signedIn() || isLocalAccount(m))) ? id : null;
  });
  const [selectedLedgerId, setSelectedLedgerId] = useState(null);
  const [view, setView] = useState("chat"); // "chat" | "monthlyTotals" | "monthlyHistory"
  const [, setBillsVersion] = useState(0);
  const [ledgerVersion, setLedgerVersion] = useState(0);

  const bills = selectedLedgerId ? loadBills(selectedLedgerId) : [];


  useEffect(() => {
    const handler = () => { setMembers(loadMembers()); setBillsVersion(v => v + 1); };
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  }, []);

  useEffect(() => {
    const end = () => { setUserId(null); setSelectedLedgerId(null); };
    window.addEventListener("session-ended", end);
    return () => window.removeEventListener("session-ended", end);
  }, []);

  useEffect(() => {
    if (userId) saveUser(userId);
    else clearUser();
  }, [userId]);

  useEffect(() => watchAccountChange(() => window.location.reload()), []);
  useEffect(() => {
    if (!restoring) return;
    let active = true;
    const retry = () => setRetrySession(n=>n+1);
    window.addEventListener("online",retry);
    setUnavailable(false);
    restoreAccount().then(user => {
      if (!active) return;
      if (user) {
        setMembers(loadMembers());
        setUserId(user.id);
      }
      setRestoring(false);
    }).catch(()=>{if (active) setUnavailable(true);});
    return () => {active=false; window.removeEventListener("online",retry);};
  }, [restoring,retrySession]);

  const [sync, setSync] = useState("Loading");
  const [revision, setRevision] = useState(0);
  const refreshRoom = useCallback(() => {
    setSync("Refreshing");
    setRevision(value => value + 1);
  }, []);

  useEffect(() => { setView("chat"); }, [selectedLedgerId]);
  useEffect(() => {
    if (!selectedLedgerId) return;
    const ledger = loadLedgers().find(item => item.id === selectedLedgerId);
    if (!signedIn() || ledger?.offlineOnly) { setSync("Device only"); return; }
    // Reopening always starts with a full snapshot, including private claims.
    let version, timer, pending;
    let failures=0;
    let queued=false;
    function pause() {
      clearTimeout(timer);
      queued=false;
      pending?.abort();
      pending=null;
    }
    async function poll() {
      clearTimeout(timer);
      if (document.hidden || !navigator.onLine) return;
      if (pending) { queued=true; return; }
      const task=new AbortController();
      pending=task;
      const result=await syncRoom(selectedLedgerId,version,task.signal).catch(()=>null);
      if (task.signal.aborted) return;
      pending=null;
      if (result?.removed) {
        setSelectedLedgerId(null);
        return;
      }
      if (result) {
        failures=0;
        version=result.version;
        if (result.changed) setMembers(loadMembers());
        setSync("Synced");
      } else {
        failures++;
        version=null;
        setSync("Offline · showing saved data");
      }
      const delay=Math.min(30000,3000 * 2 ** Math.min(failures,4));
      timer=setTimeout(poll,queued ? 0 : delay);
      queued=false;
    }
    function resume(){
      if(document.hidden || !navigator.onLine) {
        pause();
        if(!navigator.onLine)setSync("Offline · showing saved data");
      } else poll();
    }
    function onMessage(event){
      if(event.data?.type==="inbox-changed" && event.data.room===selectedLedgerId)poll();
    }
    function onCacheChange(event){
      if(!roomCacheChanged(selectedLedgerId,event))return;
      pause();
      version=null;
      if(!document.hidden && navigator.onLine)timer=setTimeout(poll,100);
    }
    window.addEventListener("storage",onCacheChange);
    document.addEventListener("visibilitychange",resume);
    window.addEventListener("online",resume);
    window.addEventListener("offline",resume);
    navigator.serviceWorker?.addEventListener("message",onMessage);
    resume();
    return () => {
      pause();
      window.removeEventListener("storage",onCacheChange);
      document.removeEventListener("visibilitychange",resume);
      window.removeEventListener("online",resume);
      window.removeEventListener("offline",resume);
      navigator.serviceWorker?.removeEventListener("message",onMessage);
    };
  }, [selectedLedgerId, revision]);

  // Previous device-only logins remain available as read-only archives.
  const localAccounts = members.filter(isLocalAccount);

  async function access(mode, name, password) {
    const member = await account(mode, name, password);
    if (member) setMembers(loadMembers());
    return member;
  }

  async function authenticate(name, password, device) {
    if (!device) return access("login", name, password);
    const member = localAccounts.find(m => m.name.toLowerCase() === name.trim().toLowerCase());
    return member && member.passwordHash === hashPassword(password, member.salt) ? member : null;
  }

  const deleteAccount = (memberId) => {
    // Deleting an account only makes sense for accounts that live on this
    // device — server-known members (friends) are just stubs for rendering.
    const target = members.find((m) => m.id === memberId);
    if (!target || !isLocalAccount(target)) return;
    const remaining = members.filter(m => m.id !== memberId);
    saveMembers(remaining);
    setMembers(remaining);
    if (userId === memberId) {
      setUserId(null);
      setSelectedLedgerId(null);
    }
  };

  const handleCreateLedger = async name => {
    const ledger = await createLedger(name);
    setMembers(loadMembers());
    return ledger;
  };

  const handleJoinLedger = async code => {
    const ledger = await joinLedger(code);
    setMembers(loadMembers());
    return ledger;
  };

  const [listState, setListState] = useState("");
  useEffect(() => {
    if (selectedLedgerId || !userId || !signedIn()) return;
    let alive = true;
    setListState("Checking ledgers…");
    reconcileLedgersWithServer(userId, rooms => {
      const link = new URLSearchParams(location.search);
      const id = link.get("room");
      if (!alive || !id) return;
      if (rooms.some(room => room.id === id && !room.deleted && room.memberIds.includes(userId))) {
        setSync("Loading");
        setSelectedLedgerId(id);
      } else {
        history.replaceState(null,"","/");
      }
    }).catch(() => false).then(ok => {
      if (alive) setListState(ok ? "" : "Offline · showing saved ledgers");
    });
    return () => { alive = false; };
  }, [selectedLedgerId, userId, ledgerVersion]);

  // ── Routing ────────────────────────────────────────────────────────

  const me = userId ? members.find((m) => m.id === userId) : null;

  if (restoring) return (
    <main className="paper grid min-h-full place-content-center gap-4 px-6 text-center">
      <h1 className="font-display text-3xl">Settle Now</h1>
      <p role="status" className="italic">{unavailable ? "Offline · reconnect to verify your session." : "Opening your ledgers…"}</p>
      {unavailable && <>
        <button className="rounded-lg bg-sage px-6 py-3 text-ivory" onClick={()=>setRetrySession(n=>n+1)}>Retry</button>
        <button className="text-wine" onClick={()=>{logout();setRestoring(false);}}>Sign out</button>
      </>}
    </main>
  );

  if (!userId || !me) {
    return (
      <AuthScreen
        members={localAccounts}
        onSelect={setUserId}
        onCreate={(name, password) => access("signup", name, password)}
        onAuthenticate={authenticate}
        onDeleteAccount={deleteAccount}
      />
    );
  }

  if (!selectedLedgerId) {
    const ledgers = loadLedgers();
    return (
      <LedgerSelection
        user={me}
        ledgers={ledgers}
        device={!signedIn()}
        listState={listState}
        retry={() => setLedgerVersion(value => value + 1)}
        members={members}
        onSelectLedger={id => { setSync("Loading"); setSelectedLedgerId(id); }}
        onCreateLedger={handleCreateLedger}
        onJoinLedger={handleJoinLedger}
        onDeleteLedger={async (ledgerId) => {
          const result = await deleteLedger(ledgerId, userId);
          if (result.ok) {
            // Refresh local state
            setMembers(loadMembers());
            if (selectedLedgerId === ledgerId) setSelectedLedgerId(null);
          }
          return result;
        }}
        onLogout={() => {
          logout();
          setUserId(null);
          setSelectedLedgerId(null);
        }}
      />
    );
  }

  const ledgers = loadLedgers();
  const currentLedger = ledgers.find((l) => l.id === selectedLedgerId);
  if (!currentLedger) {
    setSelectedLedgerId(null);
    return null;
  }

  const ledgerMembers = getLedgerMembers(currentLedger, members);

  // Monthly Totals view
  if (view === "monthlyTotals") {
    return (
      <MonthlyTotals
        ledger={currentLedger}
        onLeave={()=>setSelectedLedgerId(null)}
        refresh={refreshRoom}
        ledgerId={currentLedger.id}
        sync={sync}
        user={me}
        members={ledgerMembers}
        bills={bills}
        onBack={() => setView("chat")}
        onMonthlyHistory={() => setView("monthlyHistory")}
      />
    );
  }

  // Monthly Total History view
  if (view === "monthlyHistory") {
    return (
      <MonthlyHistory
        user={me}
        members={ledgerMembers}
        bills={bills}
        onBack={() => setView("monthlyTotals")}
      />
    );
  }

  // Chat view
  return (
    <ChatScreen
      user={me}
      members={ledgerMembers}
      ledger={signedIn() ? currentLedger : { ...currentLedger, offlineOnly: true }}
      bills={bills}
      sync={sync}
      onRefreshBills={refreshRoom}
      onBack={() => setSelectedLedgerId(null)}
      onLogout={() => {
        logout();
        setUserId(null);
        setSelectedLedgerId(null);
      }}
      onMonthlyTotals={() => setView("monthlyTotals")}
      onMonthlyHistory={() => setView("monthlyHistory")}
    />
  );
}
