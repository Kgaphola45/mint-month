import {
  getCachedTransactions,
  saveCachedTransactions,
  putCachedTransaction,
  deleteCachedTransaction,
} from "@/lib/db";
import { create } from "zustand";
import { format, subMonths, addMonths, parse } from "date-fns";
import {
  Expense,
  Category,
  Budget,
  MonthSummary,
  RecurringTimelineItem,
  RecurringTimelineSummary,
  DebtInstalment,
  DebtSummary,
  SavingsGoal,
  SavingsSummary,
  Subscription,
  SubscriptionSummary,
  CashFlowCalendarSummary,
  CashFlowDay,
  CashFlowEvent,
  SafeToSpendSummary,
  FinancialHealthScoreSummary,
  LifeGoal,
  LifeGoalRoadmapSummary,
  User,
  RegisterInput,
  LoginInput,
} from "@/types";
import { storage } from "@/lib/storage";
import { DEFAULT_CATEGORIES } from "@/lib/constants";
import { getCurrentMonthStr, getMonthStats, getTodayDateStr } from "@/lib/utils";
import { computeEditorialStory, EditorialStoryData } from "@/lib/editorial-story";
import { computeFinancialHealthScore } from "@/lib/financial-health";
import { computeGoalRoadmap } from "@/lib/goal-roadmap";
import {
  supabaseSignIn,
  supabaseSignUp,
  supabaseSignOut,
  fetchSupabaseTransactions,
  insertSupabaseTransaction,
  updateSupabaseTransaction,
  deleteSupabaseTransaction,
  fetchSupabaseBudgets,
  upsertSupabaseBudget,
  upsertSupabaseDebitOrder,
  fetchSupabaseDebtContracts,
  upsertSupabaseDebtContract,
  deleteSupabaseDebtContract,
  pushLocalDataToSupabase,
  updateSupabaseUserSalaryAndPayday,
  updateSupabaseUserProfile,
  fetchSupabaseUserPreferences,
  upsertSupabaseUserPreferences,
  toDeterministicUUID,
} from "@/lib/supabase-sync";
import { isSupabaseConfigured } from "@/lib/supabase/client";

function safeUUID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function normalizeRecurringNote(note: string): string {
  return (note || "").replace(/\s*\(Recurring\)\s*$/i, "").trim().toLowerCase();
}

function deduplicateExpenses(expenses: Expense[]): Expense[] {
  const byId = new Map<string, Expense>();
  for (const exp of expenses) {
    const normalizedId = toDeterministicUUID(exp.id);
    const existing = byId.get(normalizedId);
    if (!existing) {
      byId.set(normalizedId, { ...exp, id: normalizedId });
    } else if (exp.id === normalizedId && existing.id !== normalizedId) {
      byId.set(normalizedId, { ...exp, id: normalizedId });
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
  );
}

function normalizeBudgetSortedIds(budgets: Budget[]): Budget[] {
  return budgets.map((b) => {
    if (!b.sortedTransactions || b.sortedTransactions.length === 0) return b;
    const normalized = Array.from(
      new Set(b.sortedTransactions.map((id) => toDeterministicUUID(id)))
    );
    return { ...b, sortedTransactions: normalized };
  });
}

interface ExpenseStore {
  selectedMonth: string; // 'YYYY-MM'
  currency: string;
  expenses: Expense[];
  categories: Category[];
  budgets: Budget[];
  recurringBudgets: Record<string, number>; // Category limits that automatically repeat every month
  clearedRecurring: Record<string, boolean>; // 'YYYY-MM:expenseId' -> boolean
  debts: DebtInstalment[]; // Debt & contract instalment plans
  savingsGoals: SavingsGoal[]; // Emergency fund, Stokvel & sinking fund vaults
  subscriptions: Subscription[]; // Subscription Detective: Netflix, Spotify, Showmax, Gym, etc.
  incomes: Record<string, number>; // Month -> Income (or 'default' -> default income)
  paydayDay: number; // 1-31, default 25
  isLoaded: boolean;

  // User Accounts & Authentication
  currentUser: User | null;
  isAuthenticated: boolean;
  users: User[];
  authModalOpen: boolean;
  authModalMode: "login" | "register";

  // Modals & transient UI
  quickAddOpen: boolean;
  budgetModalOpen: boolean;
  debtModalOpen: boolean;
  paydayModalOpen: boolean;
  simulatorModalOpen: boolean;
  storyModalOpen: boolean;
  storyMonth: string;
  commandPaletteOpen: boolean;
  digestModalOpen: boolean;
  profileModalOpen: boolean;
  subscriptionModalOpen: boolean;
  editingExpense: Expense | null;
  editingDebt: DebtInstalment | null;

  // Actions
  initStore: () => void;
  setSelectedMonth: (month: string) => void;
  goToPreviousMonth: () => void;
  goToNextMonth: () => void;
  setCurrency: (code: string) => void;
  setQuickAddOpen: (open: boolean) => void;
  setBudgetModalOpen: (open: boolean) => void;
  setDebtModalOpen: (open: boolean) => void;
  setPaydayModalOpen: (open: boolean) => void;
  setSimulatorModalOpen: (open: boolean) => void;
  setStoryModalOpen: (open: boolean) => void;
  setStoryMonth: (month: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setDigestModalOpen: (open: boolean) => void;
  setProfileModalOpen: (open: boolean) => void;
  setSubscriptionModalOpen: (open: boolean) => void;
  updateUserProfile: (updates: {
    name?: string;
    avatarColor?: string;
    monthlySalary?: number;
    paydayDay?: number;
  }) => Promise<{ success: boolean; error?: string }>;
  setAuthModalOpen: (open: boolean, mode?: "login" | "register") => void;
  login: (input: LoginInput) => Promise<{ success: boolean; error?: string }> | { success: boolean; error?: string };
  register: (input: RegisterInput) => Promise<{ success: boolean; error?: string }> | { success: boolean; error?: string };
  isSyncingSupabase: boolean;
  syncSupabaseData: (userId?: string) => Promise<void>;
  pushAllToSupabase: () => Promise<{ success: boolean; pushedCount: number; error?: string }>;
  logout: () => void;
  switchUser: (userId: string) => void;
  deleteAccount: (userId?: string) => Promise<{ success: boolean; error?: string }>;
  setEditingExpense: (expense: Expense | null) => void;
  setEditingDebt: (debt: DebtInstalment | null) => void;
  setMonthIncome: (month: string, amount: number) => void;
  setDefaultIncome: (amount: number) => void;
  setPaydayDay: (day: number) => void;

  addExpense: (expense: Omit<Expense, "id">) => void;
  updateExpense: (id: string, updates: Partial<Expense>) => void;
  deleteExpense: (id: string) => void;

  addCategory: (category: Omit<Category, "id">) => void;
  updateCategory: (id: string, updates: Partial<Category>) => void;
  deleteCategory: (id: string) => void;

  setBudget: (budget: Budget) => void;
  updateTotalBudget: (month: string, total: number) => void;
  updateCategoryBudget: (month: string, categoryId: string, amount: number) => void;
  toggleCategorySorted: (month: string, categoryId: string) => void;
  toggleTotalSorted: (month: string) => void;
  isCategorySorted: (month: string, categoryId: string) => boolean;
  setTransactionsSorted: (month: string, transactionIds: string[], isSorted: boolean) => void;
  isTransactionSorted: (month: string, transactionId: string) => boolean;

  // Options to make budget items appear in every month's budget
  toggleCategoryRecurring: (month: string, categoryId: string, amount?: number) => void;
  applyCurrentMonthBudgetsToAllMonths: (sourceMonth: string) => void;
  isCategoryRecurring: (month: string, categoryId: string) => boolean;

  // Recurring bills timeline cleared actions
  toggleRecurringCleared: (month: string, expenseId: string) => void;
  isRecurringCleared: (month: string, expenseId: string, defaultCleared: boolean) => boolean;

  // Debt & instalment actions
  addDebt: (debt: Omit<DebtInstalment, "id">) => void;
  updateDebt: (id: string, updates: Partial<DebtInstalment>) => void;
  deleteDebt: (id: string) => void;
  incrementDebtInstalment: (id: string) => void;
  decrementDebtInstalment: (id: string) => void;
  getDebtSummary: () => DebtSummary;

  // Savings vaults & Stokvel goal actions
  addSavingsGoal: (goal: Omit<SavingsGoal, "id">) => void;
  updateSavingsGoal: (id: string, updates: Partial<SavingsGoal>) => void;
  deleteSavingsGoal: (id: string) => void;
  contributeToSavingsGoal: (id: string, amount?: number) => void;
  getSavingsSummary: () => SavingsSummary;
  addSubscription: (sub: Omit<Subscription, "id">) => void;
  updateSubscription: (id: string, updates: Partial<Subscription>) => void;
  deleteSubscription: (id: string) => void;
  toggleSubscriptionForgotten: (id: string) => void;
  getSubscriptionSummary: () => SubscriptionSummary;
  updateRecurringBillAmount: (expenseId: string, newAmount: number) => void;

  resetToDefaults: () => void;
  exportDataJSON: () => string;
  exportDataCSV: () => string;
  importDataJSON: (jsonStr: string) => boolean;

  // Computed helper selectors
  getRecurringTimeline: (month?: string) => {
    items: RecurringTimelineItem[];
    summary: RecurringTimelineSummary;
  };
  getExpensesForMonth: (month?: string) => Expense[];
  getMonthSummary: (month?: string) => MonthSummary;
  getCategorySpending: (month?: string) => Array<{
    category: Category;
    spent: number;
    budget: number;
    percentage: number;
    transactionCount: number;
    isSorted: boolean;
    isRecurring: boolean;
  }>;
  getDailySpending: (month?: string) => Array<{
    day: number;
    date: string;
    spent: number;
    count: number;
  }>;
  getHistoricalTrends: (numMonths?: number) => Array<{
    month: string;
    label: string;
    spent: number;
    budget: number;
  }>;
  getCategoryById: (id: string) => Category;
  getSafeToSpend: (month?: string) => SafeToSpendSummary;
  getCashFlowCalendar: (month?: string) => CashFlowCalendarSummary;
  getFinancialHealthScore: (month?: string) => FinancialHealthScoreSummary;
  getGoalRoadmapSummary: (simulatedExtraSavings?: number) => LifeGoalRoadmapSummary;
  getEditorialStory: (month?: string) => EditorialStoryData;

  // Life Goal Roadmap actions
  lifeGoals: LifeGoal[];
  addLifeGoal: (goal: Omit<LifeGoal, "id" | "createdAt">) => void;
  updateLifeGoal: (id: string, updates: Partial<LifeGoal>) => void;
  deleteLifeGoal: (id: string) => void;
  contributeToLifeGoal: (id: string, amount: number) => void;
}

export const useExpenseStore = create<ExpenseStore>((set, get) => ({
  selectedMonth: getCurrentMonthStr(),
  currency: "ZAR",
  expenses: [],
  categories: DEFAULT_CATEGORIES,
  budgets: [],
  recurringBudgets: {},
  clearedRecurring: {},
  debts: [],
  savingsGoals: [],
  subscriptions: [],
  lifeGoals: [],
  incomes: { default: 25000 },
  paydayDay: 25,
  isLoaded: false,
  isSyncingSupabase: false,

  currentUser: null,
  isAuthenticated: false,
  users: [],
  authModalOpen: false,
  authModalMode: "login",

  quickAddOpen: false,
  budgetModalOpen: false,
  debtModalOpen: false,
  paydayModalOpen: false,
  simulatorModalOpen: false,
  storyModalOpen: false,
  storyMonth: format(subMonths(new Date(), 1), "yyyy-MM"),
  commandPaletteOpen: false,
  digestModalOpen: false,
  profileModalOpen: false,
  subscriptionModalOpen: false,
  editingExpense: null,
  editingDebt: null,

  initStore: () => {
    storage.ensureInitialized();
    const currentUser = storage.getCurrentUser();
    const users = storage.getUsers();
    const rawExpenses = storage.getExpenses();
    const expenses = deduplicateExpenses(rawExpenses);
    // Non-destructive reconciliation with IndexedDB cache (deduplicated)
    getCachedTransactions().then((cached) => {
      const current = get().expenses;
      const dedupedCached = cached && cached.length > 0 ? deduplicateExpenses(cached) : [];
      if (dedupedCached.length > current.length) {
        const merged = deduplicateExpenses([...current, ...dedupedCached]);
        set({ expenses: merged });
        storage.saveExpenses(merged);
        saveCachedTransactions(merged).catch(() => {});
      } else if (current.length > 0) {
        saveCachedTransactions(current).catch(() => {});
      }
    }).catch(console.error);
    const categories = storage.getCategories();
    const rawBudgets = storage.getBudgets();
    const budgets = normalizeBudgetSortedIds(rawBudgets);
    const recurringBudgets = storage.getRecurringBudgets();
    const clearedRecurring = storage.getClearedRecurring();
    const debts = storage.getDebts();
    const savingsGoals = storage.getSavingsGoals();
    const subscriptions = storage.getSubscriptions();
    const lifeGoals = storage.getLifeGoals();
    const incomes = storage.getIncomes();
    const paydayDay = storage.getPaydayDay();
    const currency = storage.getCurrency() || "ZAR";

    // Auto-propagate recurring expenses to current month using deterministic UUIDs
    const currentMonth = getCurrentMonthStr();
    let updatedExpenses = [...expenses];
    const recurringExpenses = expenses.filter((e) => e.isRecurring);

    for (const rec of recurringExpenses) {
      const recMonth = rec.date.slice(0, 7);
      if (recMonth < currentMonth) {
        const dayOfMonth = rec.date.slice(8, 10);
        const projectedDate = `${currentMonth}-${dayOfMonth}`;
        const projectedId = toDeterministicUUID(`rec-${rec.id}-${currentMonth}`);
        const recBaseNote = normalizeRecurringNote(rec.note);
        const alreadyExists = updatedExpenses.some(
          (e) =>
            e.id === projectedId ||
            (e.date.startsWith(currentMonth) &&
              e.categoryId === rec.categoryId &&
              normalizeRecurringNote(e.note) === recBaseNote &&
              e.amount === rec.amount)
        );

        if (!alreadyExists) {
          const cleanNote = rec.note.replace(/\s*\(Recurring\)\s*$/i, "").trim();
          updatedExpenses.push({
            id: projectedId,
            amount: rec.amount,
            categoryId: rec.categoryId,
            note: `${cleanNote} (Recurring)`,
            date: projectedDate,
            paymentMethod: rec.paymentMethod,
            isRecurring: true,
          });
        }
      }
    }

    updatedExpenses = deduplicateExpenses(updatedExpenses);
    if (
      updatedExpenses.length !== rawExpenses.length ||
      updatedExpenses.some((e, i) => e.id !== rawExpenses[i]?.id)
    ) {
      storage.saveExpenses(updatedExpenses);
    }
    if (JSON.stringify(budgets) !== JSON.stringify(rawBudgets)) {
      storage.saveBudgets(budgets);
    }

    set({
      currentUser,
      isAuthenticated: Boolean(currentUser),
      users,
      expenses: updatedExpenses,
      categories,
      budgets,
      recurringBudgets,
      clearedRecurring,
      debts,
      savingsGoals,
      subscriptions,
      lifeGoals,
      incomes,
      paydayDay,
      currency,
      isLoaded: true,
    });

    if (currentUser && isSupabaseConfigured()) {
      get().syncSupabaseData(currentUser.id);
    }
  },

  setSelectedMonth: (month: string) => {
    set({ selectedMonth: month });
  },

  goToPreviousMonth: () => {
    const current = parse(get().selectedMonth, "yyyy-MM", new Date());
    const prev = subMonths(current, 1);
    set({ selectedMonth: format(prev, "yyyy-MM") });
  },

  goToNextMonth: () => {
    const current = parse(get().selectedMonth, "yyyy-MM", new Date());
    const next = addMonths(current, 1);
    set({ selectedMonth: format(next, "yyyy-MM") });
  },

  setCurrency: (code: string) => {
    storage.saveCurrency(code);
    set({ currency: code });
  },

  setQuickAddOpen: (open: boolean) => set({ quickAddOpen: open }),
  setBudgetModalOpen: (open: boolean) => set({ budgetModalOpen: open }),
  setDebtModalOpen: (open: boolean) => set({ debtModalOpen: open }),
  setPaydayModalOpen: (open: boolean) => set({ paydayModalOpen: open }),
  setSimulatorModalOpen: (open: boolean) => set({ simulatorModalOpen: open }),
  setStoryModalOpen: (open: boolean) => set({ storyModalOpen: open }),
  setStoryMonth: (month: string) => set({ storyMonth: month }),
  setCommandPaletteOpen: (open: boolean) => set({ commandPaletteOpen: open }),
  setDigestModalOpen: (open: boolean) => set({ digestModalOpen: open }),
  setProfileModalOpen: (open: boolean) => set({ profileModalOpen: open }),
  setSubscriptionModalOpen: (open: boolean) => set({ subscriptionModalOpen: open }),
  setAuthModalOpen: (open: boolean, mode: "login" | "register" = "login") =>
    set({ authModalOpen: open, authModalMode: mode }),

  updateUserProfile: async (updates) => {
    const curUser = get().currentUser;
    if (!curUser) {
      return { success: false, error: "Please sign in to update your profile." };
    }

    const selectedMonth = get().selectedMonth;
    const nextIncomes = { ...get().incomes };
    if (typeof updates.monthlySalary === "number" && updates.monthlySalary > 0) {
      nextIncomes.default = updates.monthlySalary;
      nextIncomes[selectedMonth] = updates.monthlySalary;
      storage.saveIncomes(nextIncomes);
    }

    let nextPayday = get().paydayDay;
    if (typeof updates.paydayDay === "number" && updates.paydayDay >= 1 && updates.paydayDay <= 31) {
      nextPayday = Math.max(1, Math.min(31, updates.paydayDay));
      storage.savePaydayDay(nextPayday);
    }

    const updatedLocalUser =
      storage.updateUserProfile(curUser.id, updates) ||
      storage.updateUserProfile(curUser.email, updates) || {
        ...curUser,
        ...(updates.name ? { name: updates.name.trim() } : {}),
        ...(updates.avatarColor ? { avatarColor: updates.avatarColor } : {}),
        ...(typeof updates.monthlySalary === "number" ? { monthlySalary: updates.monthlySalary } : {}),
        ...(typeof updates.paydayDay === "number" ? { paydayDay: nextPayday } : {}),
      };

    set({
      currentUser: updatedLocalUser,
      users: storage.getUsers(),
      incomes: nextIncomes,
      paydayDay: nextPayday,
    });

    if (isSupabaseConfigured()) {
      await updateSupabaseUserProfile(curUser.id, {
        ...updates,
        paydayDay: nextPayday,
        incomes: nextIncomes,
      });
    }

    return { success: true };
  },

  syncSupabaseData: async (userId?: string) => {
    const targetUserId = userId || get().currentUser?.id;
    if (!targetUserId || !isSupabaseConfigured()) return;

    try {
      set({ isSyncingSupabase: true });
      const [remoteTxs, remoteBgs, remoteDebts, remotePrefs] = await Promise.all([
        fetchSupabaseTransactions(targetUserId),
        fetchSupabaseBudgets(targetUserId),
        fetchSupabaseDebtContracts(targetUserId),
        fetchSupabaseUserPreferences(targetUserId),
      ]);

      const cur = get();
      const localExpenses = cur.expenses.length > 0 ? cur.expenses : storage.getExpenses();
      const localBudgets = cur.budgets.length > 0 ? cur.budgets : storage.getBudgets();
      const localDebts = cur.debts.length > 0 ? cur.debts : storage.getDebts();
      const localCategories =
        cur.categories.length > 0 ? cur.categories : storage.getCategories();
      const localIncomes = storage.getIncomes();
      const localPayday = storage.getPaydayDay();
      const localRecurringBudgets = storage.getRecurringBudgets();
      const localClearedRecurring = storage.getClearedRecurring();
      const localSavingsGoals =
        cur.savingsGoals.length > 0 ? cur.savingsGoals : storage.getSavingsGoals();
      const localSubscriptions =
        cur.subscriptions.length > 0 ? cur.subscriptions : storage.getSubscriptions();
      const localLifeGoals =
        cur.lifeGoals.length > 0 ? cur.lifeGoals : storage.getLifeGoals();

      // 1. NON-DESTRUCTIVE TRANSACTIONS MERGE (normalized to deterministic UUIDs to prevent rec-... / UUID duplicates)
      const txMap = new Map<string, Expense>();
      for (const e of localExpenses) {
        const normId = toDeterministicUUID(e.id);
        txMap.set(normId, { ...e, id: normId });
      }
      for (const r of (remoteTxs || [])) {
        const normId = toDeterministicUUID(r.id);
        txMap.set(normId, { ...r, id: normId });
      }
      const mergedExpenses = Array.from(txMap.values()).sort(
        (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
      );

      // Auto-upload any local expenses that don't yet exist in Supabase
      const remoteTxIds = new Set((remoteTxs || []).map((r) => toDeterministicUUID(r.id)));
      const localOnlyTxs = localExpenses
        .map((e) => ({ ...e, id: toDeterministicUUID(e.id) }))
        .filter((e) => !remoteTxIds.has(e.id));
      if (localOnlyTxs.length > 0) {
        Promise.all(localOnlyTxs.map((e) => insertSupabaseTransaction(e, targetUserId))).catch(console.error);
      }

      // 2. NON-DESTRUCTIVE BUDGETS MERGE (normalize sortedTransactions IDs to match deterministic UUIDs)
      const bgMap = new Map<string, Budget>();
      for (const b of normalizeBudgetSortedIds(localBudgets)) {
        bgMap.set(b.month, b);
      }
      const budgetsNeedingRemoteCleanup: Budget[] = [];
      for (const r of (remoteBgs || [])) {
        const hadLegacySortedIds = (r.sortedTransactions || []).some(
          (id) => toDeterministicUUID(id) !== id
        );
        const normalizedRemoteSorted = (r.sortedTransactions || []).map((id) =>
          toDeterministicUUID(id)
        );
        const local = bgMap.get(r.month);
        if (local) {
          const mergedBudget: Budget = {
            month: r.month,
            total: r.total > 0 ? r.total : local.total,
            categories: { ...local.categories, ...r.categories },
            sortedCategories: Array.from(
              new Set([...(local.sortedCategories || []), ...(r.sortedCategories || [])])
            ),
            sortedTransactions: Array.from(
              new Set([...(local.sortedTransactions || []), ...normalizedRemoteSorted])
            ),
            recurringCategories: Array.from(
              new Set([...(local.recurringCategories || []), ...(r.recurringCategories || [])])
            ),
            isTotalSorted: r.isTotalSorted !== undefined ? r.isTotalSorted : local.isTotalSorted,
          };
          bgMap.set(r.month, mergedBudget);
          if (hadLegacySortedIds) {
            budgetsNeedingRemoteCleanup.push(mergedBudget);
          }
        } else {
          const normalizedRemote: Budget = {
            ...r,
            sortedTransactions: Array.from(new Set(normalizedRemoteSorted)),
          };
          bgMap.set(r.month, normalizedRemote);
          if (hadLegacySortedIds) {
            budgetsNeedingRemoteCleanup.push(normalizedRemote);
          }
        }
      }
      const mergedBudgets = Array.from(bgMap.values());

      const remoteBgMonths = new Set((remoteBgs || []).map((r) => r.month));
      const localOnlyBgs = normalizeBudgetSortedIds(localBudgets).filter(
        (b) => !remoteBgMonths.has(b.month)
      );
      const budgetsToSync = [...localOnlyBgs, ...budgetsNeedingRemoteCleanup];
      if (budgetsToSync.length > 0) {
        Promise.all(budgetsToSync.map((b) => upsertSupabaseBudget(b, targetUserId))).catch(console.error);
      }

      // 3. NON-DESTRUCTIVE DEBTS MERGE
      const debtMap = new Map<string, DebtInstalment>();
      for (const d of localDebts) {
        debtMap.set(d.id, d);
      }
      for (const r of (remoteDebts || [])) {
        debtMap.set(r.id, r);
      }
      const mergedDebts = Array.from(debtMap.values());

      const remoteDebtIds = new Set((remoteDebts || []).map((r) => r.id));
      const localOnlyDebts = localDebts.filter((d) => !remoteDebtIds.has(d.id));
      if (localOnlyDebts.length > 0) {
        Promise.all(localOnlyDebts.map((d) => upsertSupabaseDebtContract(d, targetUserId))).catch(console.error);
      }

      // 4. NON-DESTRUCTIVE CATEGORIES, INCOMES (SALARY), PAYDAY & PREFERENCES MERGE
      const catMap = new Map<string, Category>();
      for (const c of DEFAULT_CATEGORIES) {
        catMap.set(c.id, c);
      }
      for (const c of localCategories) {
        catMap.set(c.id, c);
      }
      if (remotePrefs?.categories && Array.isArray(remotePrefs.categories)) {
        for (const rc of remotePrefs.categories) {
          if (rc && rc.id) {
            catMap.set(rc.id, rc);
          }
        }
      }
      const mergedCategories = Array.from(catMap.values());

      const mergedIncomes: Record<string, number> = {
        ...localIncomes,
        ...(remotePrefs?.incomes || {}),
      };
      if (remotePrefs?.monthlySalary && remotePrefs.monthlySalary > 0) {
        mergedIncomes.default = remotePrefs.monthlySalary;
      }

      const mergedPaydayDay =
        remotePrefs?.paydayDay && remotePrefs.paydayDay >= 1 && remotePrefs.paydayDay <= 31
          ? remotePrefs.paydayDay
          : localPayday || 25;

      const mergedRecurringBudgets: Record<string, number> = {
        ...localRecurringBudgets,
        ...(remotePrefs?.recurringBudgets || {}),
      };

      const mergedClearedRecurring: Record<string, boolean> = {
        ...localClearedRecurring,
        ...(remotePrefs?.clearedRecurring || {}),
      };

      const savingsMap = new Map<string, SavingsGoal>();
      for (const g of localSavingsGoals) {
        savingsMap.set(g.id, g);
      }
      if (remotePrefs?.savingsGoals && Array.isArray(remotePrefs.savingsGoals)) {
        for (const rg of remotePrefs.savingsGoals) {
          if (rg && rg.id) {
            savingsMap.set(rg.id, rg);
          }
        }
      }
      const mergedSavingsGoals = Array.from(savingsMap.values());

      const subsMap = new Map<string, Subscription>();
      for (const s of localSubscriptions) {
        subsMap.set(s.id, s);
      }
      if (remotePrefs?.subscriptions && Array.isArray(remotePrefs.subscriptions)) {
        for (const rs of remotePrefs.subscriptions) {
          if (rs && rs.id) {
            subsMap.set(rs.id, rs);
          }
        }
      }
      const mergedSubscriptions = Array.from(subsMap.values());

      const lifeGoalsMap = new Map<string, LifeGoal>();
      for (const lg of localLifeGoals) {
        lifeGoalsMap.set(lg.id, lg);
      }
      if (remotePrefs?.lifeGoals && Array.isArray(remotePrefs.lifeGoals)) {
        for (const rlg of remotePrefs.lifeGoals) {
          if (rlg && rlg.id) {
            lifeGoalsMap.set(rlg.id, rlg);
          }
        }
      }
      const mergedLifeGoals = Array.from(lifeGoalsMap.values());

      const activeUser = get().currentUser;
      const updatedUser = activeUser
        ? {
            ...activeUser,
            monthlySalary: mergedIncomes.default || activeUser.monthlySalary || 25000,
            paydayDay: mergedPaydayDay,
          }
        : null;

      // Commit merged data everywhere
      set({
        expenses: mergedExpenses,
        budgets: mergedBudgets,
        debts: mergedDebts,
        savingsGoals: mergedSavingsGoals,
        subscriptions: mergedSubscriptions,
        lifeGoals: mergedLifeGoals,
        categories: mergedCategories,
        incomes: mergedIncomes,
        paydayDay: mergedPaydayDay,
        recurringBudgets: mergedRecurringBudgets,
        clearedRecurring: mergedClearedRecurring,
        ...(updatedUser ? { currentUser: updatedUser } : {}),
      });
      storage.saveExpenses(mergedExpenses);
      storage.saveBudgets(mergedBudgets);
      storage.saveDebts(mergedDebts);
      storage.saveSavingsGoals(mergedSavingsGoals);
      storage.saveSubscriptions(mergedSubscriptions);
      storage.saveLifeGoals(mergedLifeGoals);
      storage.saveCategories(mergedCategories);
      storage.saveIncomes(mergedIncomes);
      storage.savePaydayDay(mergedPaydayDay);
      storage.saveRecurringBudgets(mergedRecurringBudgets);
      storage.saveClearedRecurring(mergedClearedRecurring);
      saveCachedTransactions(mergedExpenses).catch(() => {});

      // Push merged preferences (custom categories, salary, payday, recurring budgets, savings goals, subscriptions, life goals) back to Supabase
      upsertSupabaseUserPreferences(targetUserId, {
        categories: mergedCategories,
        incomes: mergedIncomes,
        paydayDay: mergedPaydayDay,
        monthlySalary: mergedIncomes.default || 25000,
        recurringBudgets: mergedRecurringBudgets,
        clearedRecurring: mergedClearedRecurring,
        savingsGoals: mergedSavingsGoals,
        subscriptions: mergedSubscriptions,
        lifeGoals: mergedLifeGoals,
      }).catch(console.error);
    } catch (err) {
      console.error("Supabase sync error:", err);
    } finally {
      set({ isSyncingSupabase: false });
    }
  },

  pushAllToSupabase: async () => {
    const currentUser = get().currentUser;
    if (!currentUser?.id || !isSupabaseConfigured()) {
      return { success: false, pushedCount: 0, error: "Please sign in to push records to Supabase." };
    }
    return await pushLocalDataToSupabase(
      {
        expenses: get().expenses,
        budgets: get().budgets,
        debts: get().debts,
        categories: get().categories,
        incomes: get().incomes,
        paydayDay: get().paydayDay,
        recurringBudgets: get().recurringBudgets,
        clearedRecurring: get().clearedRecurring,
      },
      currentUser.id
    );
  },

  login: async (input) => {
    let supaError: string | undefined;
    if (isSupabaseConfigured()) {
      const supa = await supabaseSignIn(input.email, input.password);
      if (supa.success && supa.user) {
        storage.setCurrentUser(supa.user);
        const userExpenses = storage.getExpenses();
        const userBudgets = storage.getBudgets();
        const userDebts = storage.getDebts();
        set({
          currentUser: supa.user,
          isAuthenticated: true,
          expenses: userExpenses,
          budgets: userBudgets,
          debts: userDebts,
          authModalOpen: false,
        });
        await get().syncSupabaseData(supa.user.id);
        return { success: true };
      }
      supaError = supa.error;
    }
    const res = storage.authenticateUser(input.email, input.password);
    if (res.success && res.user) {
      storage.setCurrentUser(res.user);
      set({
        currentUser: res.user,
        isAuthenticated: true,
        expenses: storage.getExpenses(),
        budgets: storage.getBudgets(),
        debts: storage.getDebts(),
        authModalOpen: false,
      });
      get().initStore();
      return { success: true };
    }
    const finalError =
      supaError === "Invalid login credentials"
        ? "Invalid email or password. If you haven't registered this account yet, please sign up."
        : supaError || res.error || "Authentication failed. Please check your credentials.";
    return { success: false, error: finalError };
  },

  register: async (input) => {
    if (isSupabaseConfigured()) {
      const supa = await supabaseSignUp(input.name, input.email, input.password, input.monthlySalary);
      if (supa.success && supa.user) {
        const cur = get();
        const existingExpenses = cur.expenses.length > 0 ? cur.expenses : storage.getExpenses();
        const existingBudgets = cur.budgets.length > 0 ? cur.budgets : storage.getBudgets();
        const existingDebts = cur.debts.length > 0 ? cur.debts : storage.getDebts();

        storage.setCurrentUser(supa.user);
        storage.saveExpenses(existingExpenses);
        storage.saveBudgets(existingBudgets);
        storage.saveDebts(existingDebts);

        set({
          currentUser: supa.user,
          isAuthenticated: true,
          expenses: existingExpenses,
          budgets: existingBudgets,
          debts: existingDebts,
          recurringBudgets: storage.getRecurringBudgets(),
          clearedRecurring: storage.getClearedRecurring(),
          incomes: { default: input.monthlySalary || 25000 },
          authModalOpen: false,
        });

        pushLocalDataToSupabase(
          { expenses: existingExpenses, budgets: existingBudgets, debts: existingDebts },
          supa.user.id
        ).catch(console.error);

        await get().syncSupabaseData(supa.user.id);
        return { success: true };
      }
    }
    const res = storage.registerUser(
      input.name,
      input.email,
      input.password,
      input.monthlySalary
    );
    if (res.success && res.user) {
      const cur = get();
      const existingExpenses = cur.expenses.length > 0 ? cur.expenses : storage.getExpenses();
      const existingBudgets = cur.budgets.length > 0 ? cur.budgets : storage.getBudgets();
      const existingDebts = cur.debts.length > 0 ? cur.debts : storage.getDebts();

      storage.setCurrentUser(res.user);
      storage.saveExpenses(existingExpenses);
      storage.saveBudgets(existingBudgets);
      storage.saveDebts(existingDebts);

      set({
        currentUser: res.user,
        isAuthenticated: true,
        expenses: existingExpenses,
        budgets: existingBudgets,
        debts: existingDebts,
        recurringBudgets: storage.getRecurringBudgets(),
        clearedRecurring: storage.getClearedRecurring(),
        incomes: { default: input.monthlySalary || 25000 },
        users: storage.getUsers(),
        authModalOpen: false,
      });
      return { success: true };
    }
    return { success: false, error: res.error || "Registration failed" };
  },

  logout: () => {
    if (isSupabaseConfigured()) {
      supabaseSignOut().catch(() => {});
    }
    storage.logoutUser();
    set({
      currentUser: null,
      isAuthenticated: false,
      expenses: [],
      budgets: [],
      debts: [],
      recurringBudgets: {},
      clearedRecurring: {},
    });
    get().initStore();
  },

  switchUser: (userId: string) => {
    const users = storage.getUsers();
    const target = users.find((u) => u.id === userId);
    if (target) {
      storage.setCurrentUser(target);
      set({
        currentUser: target,
        isAuthenticated: true,
      });
      get().initStore();
    }
  },

  deleteAccount: async (userId?: string) => {
    const current = get().currentUser;
    const targetId = userId || current?.id;
    if (!targetId) {
      return { success: false, error: "No account selected for deletion." };
    }

    const users = storage.getUsers();
    const targetUser =
      users.find((u) => u.id === targetId) || (current?.id === targetId ? current : null);

    // 1. Purge from server DB if user had an email
    if (targetUser?.email) {
      try {
        await fetch("/api/auth/delete-account", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: targetUser.email }),
        });
      } catch {
        // Proceed even if server route or network fails
      }
    }

    // 2. Purge client-side records
    const deleted = storage.deleteUserAccount(targetId);
    if (!deleted) {
      return { success: false, error: "Failed to remove user account from local storage." };
    }

    const remainingUsers = storage.getUsers();

    // 3. Reset store if active user was purged
    if (current?.id === targetId) {
      set({
        currentUser: null,
        isAuthenticated: false,
        users: remainingUsers,
        expenses: [],
        categories: DEFAULT_CATEGORIES,
        budgets: [],
        recurringBudgets: {},
        clearedRecurring: {},
        debts: [],
      });
      get().initStore();
    } else {
      set({ users: remainingUsers });
    }

    return { success: true };
  },

  setEditingExpense: (expense: Expense | null) => set({ editingExpense: expense }),
  setEditingDebt: (debt: DebtInstalment | null) => set({ editingDebt: debt }),

  setMonthIncome: (month: string, amount: number) => {
    const updated = { ...get().incomes, [month]: amount };
    storage.saveIncomes(updated);
    const curUser = get().currentUser;
    const updatedUser = curUser ? { ...curUser, monthlySalary: amount } : null;
    set({
      incomes: updated,
      ...(updatedUser ? { currentUser: updatedUser, users: storage.getUsers() } : {}),
    });
    if (curUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(curUser.id, {
        incomes: updated,
        monthlySalary: updated.default || amount,
      }).catch(console.error);
    }
  },

  setDefaultIncome: (amount: number) => {
    const updated = { ...get().incomes, default: amount };
    storage.saveIncomes(updated);
    const curUser = get().currentUser;
    const updatedUser = curUser ? { ...curUser, monthlySalary: amount } : null;
    set({
      incomes: updated,
      ...(updatedUser ? { currentUser: updatedUser, users: storage.getUsers() } : {}),
    });
    if (curUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(curUser.id, {
        incomes: updated,
        monthlySalary: amount,
      }).catch(console.error);
    }
  },

  setPaydayDay: (day: number) => {
    const clamped = Math.max(1, Math.min(31, day));
    storage.savePaydayDay(clamped);
    const curUser = get().currentUser;
    const updatedUser = curUser ? { ...curUser, paydayDay: clamped } : null;
    set({
      paydayDay: clamped,
      ...(updatedUser ? { currentUser: updatedUser, users: storage.getUsers() } : {}),
    });
    if (curUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(curUser.id, {
        paydayDay: clamped,
      }).catch(console.error);
    }
  },

  addDebt: (debtData) => {
    const id = safeUUID();
    const totalAmount =
      debtData.totalAmount || debtData.totalInstalments * debtData.monthlyAmount;
    const isPaidOff = debtData.paidInstalments >= debtData.totalInstalments;

    const newDebt: DebtInstalment = {
      ...debtData,
      id,
      totalAmount,
      isPaidOff,
    };

    const updated = [...get().debts, newDebt];
    storage.saveDebts(updated);
    set({ debts: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseDebtContract(newDebt, currentUser.id).catch(console.error);
    }
  },

  updateDebt: (id, updates) => {
    let targetDebt: DebtInstalment | undefined;
    const updated = get().debts.map((d) => {
      if (d.id !== id) return d;
      const merged = { ...d, ...updates };
      if (merged.paidInstalments >= merged.totalInstalments) {
        merged.isPaidOff = true;
      } else if (
        updates.paidInstalments !== undefined &&
        merged.paidInstalments < merged.totalInstalments
      ) {
        merged.isPaidOff = false;
      }
      targetDebt = merged;
      return merged;
    });
    storage.saveDebts(updated);
    set({ debts: updated });

    const currentUser = get().currentUser;
    if (targetDebt && currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseDebtContract(targetDebt, currentUser.id).catch(console.error);
    }
  },

  deleteDebt: (id) => {
    const updated = get().debts.filter((d) => d.id !== id);
    storage.saveDebts(updated);
    set({ debts: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      deleteSupabaseDebtContract(id, currentUser.id).catch(console.error);
    }
  },

  incrementDebtInstalment: (id) => {
    let targetDebt: DebtInstalment | undefined;
    const updated = get().debts.map((d) => {
      if (d.id !== id) return d;
      const paid = Math.min(d.totalInstalments, (d.paidInstalments || 0) + 1);
      targetDebt = {
        ...d,
        paidInstalments: paid,
        isPaidOff: paid >= d.totalInstalments,
      };
      return targetDebt;
    });
    storage.saveDebts(updated);
    set({ debts: updated });

    const currentUser = get().currentUser;
    if (targetDebt && currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseDebtContract(targetDebt, currentUser.id).catch(console.error);
    }
  },

  decrementDebtInstalment: (id) => {
    let targetDebt: DebtInstalment | undefined;
    const updated = get().debts.map((d) => {
      if (d.id !== id) return d;
      const paid = Math.max(0, (d.paidInstalments || 0) - 1);
      targetDebt = {
        ...d,
        paidInstalments: paid,
        isPaidOff: paid >= d.totalInstalments,
      };
      return targetDebt;
    });
    storage.saveDebts(updated);
    set({ debts: updated });

    const currentUser = get().currentUser;
    if (targetDebt && currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseDebtContract(targetDebt, currentUser.id).catch(console.error);
    }
  },

  getDebtSummary: () => {
    const debts = get().debts;
    let totalContractValue = 0;
    let totalPaid = 0;
    let totalRemaining = 0;
    let totalMonthly = 0;
    let activeCount = 0;
    let paidOffCount = 0;

    let minRemainingMonths = Infinity;
    let nextPayoffName: string | undefined;

    for (const d of debts) {
      const isPaid = d.isPaidOff || d.paidInstalments >= d.totalInstalments;
      const contractVal =
        d.totalAmount || d.totalInstalments * d.monthlyAmount;
      const paidVal = d.paidInstalments * d.monthlyAmount;
      const remVal = Math.max(
        0,
        (d.totalInstalments - d.paidInstalments) * d.monthlyAmount
      );
      const remMonths = Math.max(0, d.totalInstalments - d.paidInstalments);

      totalContractValue += contractVal;
      totalPaid += paidVal;
      totalRemaining += remVal;

      if (isPaid) {
        paidOffCount++;
      } else {
        activeCount++;
        totalMonthly += d.monthlyAmount;
        if (remMonths > 0 && remMonths < minRemainingMonths) {
          minRemainingMonths = remMonths;
          nextPayoffName = d.name;
        }
      }
    }

    const overallProgress =
      totalContractValue > 0
        ? Math.round((totalPaid / totalContractValue) * 100)
        : 100;

    return {
      totalMonthly,
      totalRemaining,
      totalPaid,
      totalContractValue,
      overallProgress,
      activeCount,
      paidOffCount,
      nextPayoffName:
        minRemainingMonths < Infinity ? nextPayoffName : undefined,
      nextPayoffMonths:
        minRemainingMonths < Infinity ? minRemainingMonths : undefined,
    };
  },

  addSavingsGoal: (goalData) => {
    const id = safeUUID();
    const isCompleted = (goalData.savedAmount || 0) >= goalData.targetAmount;
    const newGoal: SavingsGoal = {
      ...goalData,
      id,
      isCompleted,
      createdAt: new Date().toISOString(),
    };
    const updated = [...get().savingsGoals, newGoal];
    storage.saveSavingsGoals(updated);
    set({ savingsGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        savingsGoals: updated,
      }).catch(console.error);
    }
  },

  updateSavingsGoal: (id, updates) => {
    const updated = get().savingsGoals.map((g) => {
      if (g.id !== id) return g;
      const merged = { ...g, ...updates };
      merged.isCompleted = merged.savedAmount >= merged.targetAmount;
      return merged;
    });
    storage.saveSavingsGoals(updated);
    set({ savingsGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        savingsGoals: updated,
      }).catch(console.error);
    }
  },

  deleteSavingsGoal: (id) => {
    const updated = get().savingsGoals.filter((g) => g.id !== id);
    storage.saveSavingsGoals(updated);
    set({ savingsGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        savingsGoals: updated,
      }).catch(console.error);
    }
  },

  contributeToSavingsGoal: (id, customAmount) => {
    const updated = get().savingsGoals.map((g) => {
      if (g.id !== id) return g;
      const delta = customAmount !== undefined ? customAmount : g.monthlyContribution;
      const nextSaved = Math.max(0, (g.savedAmount || 0) + delta);
      return {
        ...g,
        savedAmount: nextSaved,
        isCompleted: nextSaved >= g.targetAmount,
      };
    });
    storage.saveSavingsGoals(updated);
    set({ savingsGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        savingsGoals: updated,
      }).catch(console.error);
    }
  },

  getSavingsSummary: () => {
    const goals = get().savingsGoals;
    let totalMonthlyRingFenced = 0;
    let totalSaved = 0;
    let totalTarget = 0;
    let activeCount = 0;
    let completedCount = 0;

    for (const g of goals) {
      const done = Boolean(g.isCompleted || g.savedAmount >= g.targetAmount);
      totalSaved += g.savedAmount || 0;
      totalTarget += g.targetAmount || 0;
      if (done) {
        completedCount++;
      } else {
        activeCount++;
        if (g.ringFenceInSafeToSpend) {
          totalMonthlyRingFenced += g.monthlyContribution || 0;
        }
      }
    }

    const overallProgress =
      totalTarget > 0 ? Math.min(100, Math.round((totalSaved / totalTarget) * 100)) : 0;

    return {
      totalMonthlyRingFenced,
      totalSaved,
      totalTarget,
      overallProgress,
      activeCount,
      completedCount,
    };
  },

  addSubscription: (subData) => {
    const id = `sub-${Date.now()}`;
    const newSub: Subscription = {
      ...subData,
      id,
      isActive: subData.isActive ?? true,
      createdAt: new Date().toISOString(),
    };
    const updated = [...get().subscriptions, newSub];
    storage.saveSubscriptions(updated);
    set({ subscriptions: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        subscriptions: updated,
      }).catch(console.error);
    }
  },

  updateSubscription: (id, updates) => {
    const updated = get().subscriptions.map((s) => (s.id === id ? { ...s, ...updates } : s));
    storage.saveSubscriptions(updated);
    set({ subscriptions: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        subscriptions: updated,
      }).catch(console.error);
    }
  },

  deleteSubscription: (id) => {
    const updated = get().subscriptions.filter((s) => s.id !== id);
    storage.saveSubscriptions(updated);
    set({ subscriptions: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        subscriptions: updated,
      }).catch(console.error);
    }
  },

  toggleSubscriptionForgotten: (id) => {
    const updated = get().subscriptions.map((s) =>
      s.id === id ? { ...s, isForgotten: !s.isForgotten } : s
    );
    storage.saveSubscriptions(updated);
    set({ subscriptions: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        subscriptions: updated,
      }).catch(console.error);
    }
  },

  getSubscriptionSummary: () => {
    const subs = get().subscriptions.filter((s) => s.isActive);
    let totalMonthly = 0;
    const activeCount = subs.length;
    let forgottenCount = 0;
    let forgottenAnnualSavings = 0;
    let priceHikedCount = 0;
    let totalPriceHikeAnnualImpact = 0;

    for (const s of subs) {
      totalMonthly += s.monthlyAmount || 0;
      if (s.isForgotten) {
        forgottenCount++;
        forgottenAnnualSavings += (s.monthlyAmount || 0) * 12;
      }
      if (s.previousAmount && s.monthlyAmount > s.previousAmount) {
        priceHikedCount++;
        totalPriceHikeAnnualImpact += (s.monthlyAmount - s.previousAmount) * 12;
      }
    }

    return {
      totalMonthly,
      totalAnnual: totalMonthly * 12,
      activeCount,
      forgottenCount,
      forgottenAnnualSavings,
      priceHikedCount,
      totalPriceHikeAnnualImpact,
    };
  },

  addLifeGoal: (goalData) => {
    const id = safeUUID();
    const newGoal: LifeGoal = {
      ...goalData,
      id,
      createdAt: new Date().toISOString(),
    };
    const updated = [...get().lifeGoals, newGoal];
    storage.saveLifeGoals(updated);
    set({ lifeGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        lifeGoals: updated,
      }).catch(console.error);
    }
  },

  updateLifeGoal: (id, updates) => {
    const updated = get().lifeGoals.map((g) => (g.id === id ? { ...g, ...updates } : g));
    storage.saveLifeGoals(updated);
    set({ lifeGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        lifeGoals: updated,
      }).catch(console.error);
    }
  },

  deleteLifeGoal: (id) => {
    const updated = get().lifeGoals.filter((g) => g.id !== id);
    storage.saveLifeGoals(updated);
    set({ lifeGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        lifeGoals: updated,
      }).catch(console.error);
    }
  },

  contributeToLifeGoal: (id, amount) => {
    if (amount <= 0) return;
    const updated = get().lifeGoals.map((g) => {
      if (g.id !== id) return g;
      const newSaved = g.currentSaved + amount;
      const isCompleted = newSaved >= g.targetAmount;
      return {
        ...g,
        currentSaved: newSaved,
        isCompleted: isCompleted || g.isCompleted,
      };
    });
    storage.saveLifeGoals(updated);
    set({ lifeGoals: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        lifeGoals: updated,
      }).catch(console.error);
    }
  },

  getGoalRoadmapSummary: (simulatedExtraSavings?: number) => {
    const safeToSpend = get().getSafeToSpend();
    return computeGoalRoadmap({
      goals: get().lifeGoals,
      monthlyDiscretionaryCapacity: Math.max(0, safeToSpend.safeToSpendPool),
      simulatedExtraSavings: simulatedExtraSavings ?? 500,
    });
  },

  updateRecurringBillAmount: (expenseId: string, newAmount: number) => {
    if (newAmount <= 0) return;
    const targetMonth = get().selectedMonth;
    const allExpenses = [...get().expenses];
    const targetExp = allExpenses.find((e) => e.id === expenseId);

    if (targetExp) {
      const oldAmount = targetExp.amount;
      const cleanNote = (targetExp.note || "").replace(/\s*\(Recurring\)\s*/i, "").trim();
      const prevMonthStr = format(subMonths(parse(targetMonth, "yyyy-MM", new Date()), 1), "yyyy-MM");

      // Ensure a baseline record exists in previous month so Price-Hike detection has the prior cleared price
      const hasPrevBaseline = allExpenses.some(
        (e) =>
          e.isRecurring &&
          e.date.startsWith(prevMonthStr) &&
          (e.note || "").replace(/\s*\(Recurring\)\s*/i, "").trim().toLowerCase() ===
            cleanNote.toLowerCase()
      );

      if (!hasPrevBaseline && oldAmount !== newAmount) {
        const dayPart = targetExp.date.slice(8, 10) || "01";
        const baselineExp: Expense = {
          id: safeUUID(),
          amount: oldAmount,
          categoryId: targetExp.categoryId,
          note: targetExp.note,
          date: `${prevMonthStr}-${dayPart}`,
          paymentMethod: targetExp.paymentMethod,
          isRecurring: true,
          createdAt: new Date().toISOString(),
        };
        allExpenses.push(baselineExp);
        const curUser = get().currentUser;
        if (curUser?.id && isSupabaseConfigured()) {
          insertSupabaseTransaction(baselineExp, curUser.id).catch(console.error);
        }
      }

      const updatedExpenses = allExpenses.map((e) =>
        e.id === expenseId ? { ...e, amount: newAmount } : e
      );
      storage.saveExpenses(updatedExpenses);
      set({ expenses: updatedExpenses });

      const curUser = get().currentUser;
      if (curUser?.id && isSupabaseConfigured()) {
        updateSupabaseTransaction(expenseId, { amount: newAmount }, curUser.id).catch(
          console.error
        );
      }
    }
  },

  addExpense: (expenseData) => {
    const id = safeUUID();
    const newExpense: Expense = {
      ...expenseData,
      id,
      createdAt: new Date().toISOString(),
    };

    const updated = [newExpense, ...get().expenses];
    storage.saveExpenses(updated);
    putCachedTransaction(newExpense).catch(console.error);
    set({ expenses: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      insertSupabaseTransaction(newExpense, currentUser.id).then((saved) => {
        if (saved && saved.id !== newExpense.id) {
          const remapped = get().expenses.map((e) => (e.id === newExpense.id ? saved : e));
          storage.saveExpenses(remapped);
          putCachedTransaction(saved).catch(console.error);
          set({ expenses: remapped });
        }
      }).catch(console.error);
    }
  },

  updateExpense: (id: string, updates: Partial<Expense>) => {
    let targetItem: Expense | undefined;
    const updated = get().expenses.map((exp) => {
      if (exp.id === id) {
        targetItem = { ...exp, ...updates };
        return targetItem;
      }
      return exp;
    });

    storage.saveExpenses(updated);
    if (targetItem) {
      putCachedTransaction(targetItem).catch(console.error);
    }
    set({ expenses: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      updateSupabaseTransaction(id, updates, currentUser.id).catch(console.error);
    }
  },

  deleteExpense: (id: string) => {
    const updated = get().expenses.filter((exp) => exp.id !== id);
    storage.saveExpenses(updated);
    deleteCachedTransaction(id).catch(console.error);
    set({ expenses: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      deleteSupabaseTransaction(id, currentUser.id).catch(console.error);
    }
  },

  addCategory: (categoryData) => {
    const id = `cat-${Date.now()}`;
    const newCategory: Category = {
      ...categoryData,
      id,
      isCustom: true,
    };
    const updated = [...get().categories, newCategory];
    storage.saveCategories(updated);
    set({ categories: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        categories: updated,
      }).catch(console.error);
    }
  },

  updateCategory: (id: string, updates: Partial<Category>) => {
    const updated = get().categories.map((cat) =>
      cat.id === id ? { ...cat, ...updates } : cat
    );
    storage.saveCategories(updated);
    set({ categories: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        categories: updated,
      }).catch(console.error);
    }
  },

  deleteCategory: (id: string) => {
    const updated = get().categories.filter((cat) => cat.id !== id);
    storage.saveCategories(updated);
    set({ categories: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseUserPreferences(currentUser.id, {
        categories: updated,
      }).catch(console.error);
    }
  },

  setBudget: (budget: Budget) => {
    const currentBudgets = get().budgets;
    const currentBudget = currentBudgets.find((b) => b.month === budget.month);
    const budgetToSave = {
      ...budget,
      sortedTransactions: budget.sortedTransactions ?? currentBudget?.sortedTransactions ?? [],
    };
    const existing = currentBudgets.filter((b) => b.month !== budget.month);
    const updated = [...existing, budgetToSave];

    // If budget has recurring categories, also update master recurringBudgets
    const recurring = { ...get().recurringBudgets };
    for (const catId of budgetToSave.recurringCategories || []) {
      if (budgetToSave.categories[catId] && budgetToSave.categories[catId] > 0) {
        recurring[catId] = budgetToSave.categories[catId];
      }
    }

    storage.saveRecurringBudgets(recurring);
    storage.saveBudgets(updated);
    set({ budgets: updated, recurringBudgets: recurring });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(budgetToSave, currentUser.id).catch(console.error);
      upsertSupabaseUserPreferences(currentUser.id, {
        recurringBudgets: recurring,
      }).catch(console.error);
    }
  },

  updateTotalBudget: (month: string, total: number) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    let targetBudget: Budget;
    let updated: Budget[];

    if (existing) {
      targetBudget = { ...existing, total };
      updated = currentBudgets.map((b) =>
        b.month === month ? targetBudget : b
      );
    } else {
      targetBudget = { month, total, categories: {}, sortedCategories: [], recurringCategories: [] };
      updated = [...currentBudgets, targetBudget];
    }

    storage.saveBudgets(updated);
    set({ budgets: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
    }
  },

  updateCategoryBudget: (month: string, categoryId: string, amount: number) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    let targetBudget: Budget;
    let updated: Budget[];

    if (existing) {
      const newCats = { ...existing.categories };
      if (amount <= 0) {
        delete newCats[categoryId];
      } else {
        newCats[categoryId] = amount;
      }
      targetBudget = { ...existing, categories: newCats };
      updated = currentBudgets.map((b) => {
        if (b.month === month) return targetBudget;
        return b;
      });
    } else {
      targetBudget = {
        month,
        total: amount,
        categories: { [categoryId]: amount },
        sortedCategories: [],
        recurringCategories: [],
      };
      updated = [
        ...currentBudgets,
        targetBudget,
      ];
    }

    // Also update recurring budget if this category is marked recurring
    if (get().recurringBudgets[categoryId]) {
      const rec = { ...get().recurringBudgets };
      if (amount <= 0) {
        delete rec[categoryId];
      } else {
        rec[categoryId] = amount;
      }
      storage.saveRecurringBudgets(rec);
      set({ recurringBudgets: rec });
    }

    storage.saveBudgets(updated);
    set({ budgets: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
    }
  },

  toggleCategorySorted: (month: string, categoryId: string) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    let targetBudget: Budget;
    let updated: Budget[];

    if (existing) {
      const currentSorted = existing.sortedCategories || [];
      const isAlreadySorted = currentSorted.includes(categoryId);
      const newSorted = isAlreadySorted
        ? currentSorted.filter((id) => id !== categoryId)
        : [...currentSorted, categoryId];

      targetBudget = { ...existing, sortedCategories: newSorted };
      updated = currentBudgets.map((b) =>
        b.month === month ? targetBudget : b
      );
    } else {
      targetBudget = {
        month,
        total: 0,
        categories: {},
        sortedCategories: [categoryId],
        recurringCategories: [],
      };
      updated = [
        ...currentBudgets,
        targetBudget,
      ];
    }

    storage.saveBudgets(updated);
    set({ budgets: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
    }
  },

  toggleTotalSorted: (month: string) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    let targetBudget: Budget;
    let updated: Budget[];

    if (existing) {
      targetBudget = { ...existing, isTotalSorted: !existing.isTotalSorted };
      updated = currentBudgets.map((b) =>
        b.month === month ? targetBudget : b
      );
    } else {
      targetBudget = {
        month,
        total: 0,
        categories: {},
        sortedCategories: [],
        recurringCategories: [],
        isTotalSorted: true,
      };
      updated = [
        ...currentBudgets,
        targetBudget,
      ];
    }

    storage.saveBudgets(updated);
    set({ budgets: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
    }
  },

  isCategorySorted: (month: string, categoryId: string) => {
    const budget = get().budgets.find((b) => b.month === month);
    return Boolean(budget?.sortedCategories?.includes(categoryId));
  },

  setTransactionsSorted: (month: string, transactionIds: string[], isSorted: boolean) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    const sortedTransactions = new Set(
      (existing?.sortedTransactions || []).map((id) => toDeterministicUUID(id))
    );

    for (const transactionId of transactionIds) {
      const normalizedId = toDeterministicUUID(transactionId);
      if (isSorted) {
        sortedTransactions.add(normalizedId);
      } else {
        sortedTransactions.delete(transactionId);
        sortedTransactions.delete(normalizedId);
      }
    }

    const targetBudget: Budget = existing
      ? { ...existing, sortedTransactions: Array.from(sortedTransactions) }
      : {
          month,
          total: 0,
          categories: {},
          sortedCategories: [],
          sortedTransactions: Array.from(sortedTransactions),
          recurringCategories: [],
        };
    const updated = existing
      ? currentBudgets.map((budget) => (budget.month === month ? targetBudget : budget))
      : [...currentBudgets, targetBudget];

    storage.saveBudgets(updated);
    set({ budgets: updated });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
    }
  },

  isTransactionSorted: (month: string, transactionId: string) => {
    const budget = get().budgets.find((b) => b.month === month);
    if (!budget?.sortedTransactions?.length) return false;
    const normalizedId = toDeterministicUUID(transactionId);
    return budget.sortedTransactions.some(
      (id) => id === transactionId || toDeterministicUUID(id) === normalizedId
    );
  },

  // Toggle whether an item / category budget appears in every month's budget
  toggleCategoryRecurring: (month: string, categoryId: string, amount?: number) => {
    const currentBudgets = get().budgets;
    const existing = currentBudgets.find((b) => b.month === month);
    const recurringBudgets = { ...get().recurringBudgets };

    const targetAmount =
      amount || existing?.categories[categoryId] || recurringBudgets[categoryId] || 0;

    let updatedBudgets: Budget[];

    if (existing) {
      const curRecurring = existing.recurringCategories || [];
      const isCurrentlyRecurring = curRecurring.includes(categoryId) || Boolean(recurringBudgets[categoryId]);

      let newRecurringList: string[];
      if (isCurrentlyRecurring) {
        newRecurringList = curRecurring.filter((id) => id !== categoryId);
        delete recurringBudgets[categoryId];
      } else {
        newRecurringList = [...curRecurring, categoryId];
        if (targetAmount > 0) {
          recurringBudgets[categoryId] = targetAmount;
        }
      }

      updatedBudgets = currentBudgets.map((b) =>
        b.month === month
          ? {
            ...b,
            recurringCategories: newRecurringList,
            categories: {
              ...b.categories,
              ...(targetAmount > 0 && !isCurrentlyRecurring ? { [categoryId]: targetAmount } : {}),
            },
          }
          : b
      );
    } else {
      recurringBudgets[categoryId] = targetAmount;
      updatedBudgets = [
        ...currentBudgets,
        {
          month,
          total: targetAmount,
          categories: targetAmount > 0 ? { [categoryId]: targetAmount } : {},
          sortedCategories: [],
          recurringCategories: [categoryId],
        },
      ];
    }

    storage.saveRecurringBudgets(recurringBudgets);
    storage.saveBudgets(updatedBudgets);
    set({ budgets: updatedBudgets, recurringBudgets });

    const currentUser = get().currentUser;
    const targetBudget = updatedBudgets.find((b) => b.month === month);
    if (currentUser?.id && isSupabaseConfigured()) {
      if (targetBudget) {
        upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
      }
      upsertSupabaseUserPreferences(currentUser.id, {
        recurringBudgets,
      }).catch(console.error);
    }
  },

  applyCurrentMonthBudgetsToAllMonths: (sourceMonth: string) => {
    const budget = get().budgets.find((b) => b.month === sourceMonth);
    if (!budget) return;

    const recurringBudgets: Record<string, number> = { ...budget.categories };
    const recurringCategories = Object.keys(budget.categories).filter((k) => budget.categories[k] > 0);

    const updatedBudgets = get().budgets.map((b) => {
      if (b.month === sourceMonth) {
        return { ...b, recurringCategories };
      }
      return b;
    });

    storage.saveRecurringBudgets(recurringBudgets);
    storage.saveBudgets(updatedBudgets);
    set({ budgets: updatedBudgets, recurringBudgets });

    const currentUser = get().currentUser;
    const targetBudget = updatedBudgets.find((b) => b.month === sourceMonth);
    if (currentUser?.id && isSupabaseConfigured()) {
      if (targetBudget) {
        upsertSupabaseBudget(targetBudget, currentUser.id).catch(console.error);
      }
      upsertSupabaseUserPreferences(currentUser.id, {
        recurringBudgets,
      }).catch(console.error);
    }
  },

  isCategoryRecurring: (month: string, categoryId: string) => {
    const recurringBudgets = get().recurringBudgets;
    if (recurringBudgets[categoryId] && recurringBudgets[categoryId] > 0) return true;
    const budget = get().budgets.find((b) => b.month === month);
    return Boolean(budget?.recurringCategories?.includes(categoryId));
  },

  toggleRecurringCleared: (month: string, expenseId: string) => {
    const key = `${month}:${expenseId}`;
    const cleared = { ...get().clearedRecurring };
    const current = cleared[key];

    if (typeof current === "boolean") {
      cleared[key] = !current;
    } else {
      const timeline = get().getRecurringTimeline(month);
      const item = timeline.items.find((i) => i.expenseId === expenseId);
      cleared[key] = !(item?.isCleared ?? false);
    }

    storage.saveClearedRecurring(cleared);
    set({ clearedRecurring: cleared });

    const currentUser = get().currentUser;
    if (currentUser?.id && isSupabaseConfigured()) {
      const timeline = get().getRecurringTimeline(month);
      const item = timeline.items.find((i) => i.expenseId === expenseId);
      if (item) {
        upsertSupabaseDebitOrder({ id: expenseId, name: item.note, amount: item.amount, due_day: item.day, is_cleared: cleared[key], month }, currentUser.id).catch(console.error);
      }
      upsertSupabaseUserPreferences(currentUser.id, {
        clearedRecurring: cleared,
      }).catch(console.error);
    }
  },

  isRecurringCleared: (month: string, expenseId: string, defaultCleared: boolean) => {
    const key = `${month}:${expenseId}`;
    const cleared = get().clearedRecurring;
    if (typeof cleared[key] === "boolean") {
      return cleared[key];
    }
    return defaultCleared;
  },

  resetToDefaults: () => {
    storage.resetAll();
    get().initStore();
  },

  exportDataJSON: () => {
    const data = {
      version: 2,
      exportedAt: new Date().toISOString(),
      currency: get().currency,
      categories: get().categories,
      expenses: get().expenses,
      budgets: get().budgets,
      recurringBudgets: get().recurringBudgets,
      debts: get().debts,
      savingsGoals: get().savingsGoals,
      subscriptions: get().subscriptions,
      incomes: get().incomes,
      paydayDay: get().paydayDay,
    };
    return JSON.stringify(data, null, 2);
  },

  exportDataCSV: () => {
    const expenses = get().expenses;
    const categories = get().categories;
    const catMap = new Map(categories.map((c) => [c.id, c.name]));

    const headers = ["ID", "Date", "Category", "Amount", "Note", "Payment Method", "Is Recurring"];
    const rows = expenses.map((e) => [
      e.id,
      e.date,
      `"${(catMap.get(e.categoryId) || "Other").replace(/"/g, '""')}"`,
      e.amount,
      `"${(e.note || "").replace(/"/g, '""')}"`,
      e.paymentMethod,
      e.isRecurring ? "Yes" : "No",
    ]);

    return [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
  },

  importDataJSON: (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      if (Array.isArray(data.expenses)) {
        storage.saveExpenses(data.expenses);
      }
      if (Array.isArray(data.categories)) {
        storage.saveCategories(data.categories);
      }
      if (Array.isArray(data.budgets)) {
        storage.saveBudgets(data.budgets);
      }
      if (data.recurringBudgets) {
        storage.saveRecurringBudgets(data.recurringBudgets);
      }
      if (Array.isArray(data.debts)) {
        storage.saveDebts(data.debts);
      }
      if (Array.isArray(data.savingsGoals)) {
        storage.saveSavingsGoals(data.savingsGoals);
      }
      if (Array.isArray(data.subscriptions)) {
        storage.saveSubscriptions(data.subscriptions);
      }
      if (data.incomes && typeof data.incomes === "object") {
        storage.saveIncomes(data.incomes);
      }
      if (typeof data.paydayDay === "number") {
        storage.savePaydayDay(data.paydayDay);
      }
      if (data.currency) {
        storage.saveCurrency(data.currency);
      }
      get().initStore();
      return true;
    } catch {
      return false;
    }
  },

  getExpensesForMonth: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    return get()
      .expenses.filter((e) => e.date.startsWith(targetMonth))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  },

  getCategoryById: (id: string) => {
    return (
      get().categories.find((c) => c.id === id) || {
        id: "cat-other",
        name: "Other",
        color: "#64748b",
        icon: "MoreHorizontal",
      }
    );
  },

  getMonthSummary: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const monthExpenses = get().expenses.filter((e) => e.date.startsWith(targetMonth));
    const totalSpent = monthExpenses.reduce((sum, e) => sum + e.amount, 0);

    const budget = get().budgets.find((b) => b.month === targetMonth);
    const catBudgets = { ...(get().recurringBudgets || {}), ...(budget?.categories || {}) };

    let totalBudget = budget?.total || 0;
    if (!totalBudget || totalBudget <= 0) {
      totalBudget = Object.values(catBudgets).reduce((sum, v) => sum + v, 0);
    }

    const { daysInMonth, daysPassed } = getMonthStats(targetMonth);
    const dailyAverage = daysPassed > 0 ? totalSpent / daysPassed : 0;
    const remaining = totalBudget > 0 ? totalBudget - totalSpent : 0;
    const percentageUsed = totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 100) : 0;

    const sortedTransactions = new Set(
      (budget?.sortedTransactions || []).map((id) => toDeterministicUUID(id))
    );
    const sortedCount = monthExpenses.filter((expense) =>
      sortedTransactions.has(toDeterministicUUID(expense.id))
    ).length;
    const budgetCategoryKeys = Object.keys(catBudgets).filter((key) => catBudgets[key] > 0);

    const recurringCategories = budget?.recurringCategories || Object.keys(get().recurringBudgets || {});
    const recurringCount = budgetCategoryKeys.filter(
      (k) => recurringCategories.includes(k) || Boolean(get().recurringBudgets?.[k])
    ).length;

    return {
      month: targetMonth,
      totalSpent,
      totalBudget,
      remaining,
      dailyAverage,
      daysPassed,
      daysInMonth,
      percentageUsed,
      sortedCount,
      totalTransactions: monthExpenses.length,
      recurringCount,
    };
  },

  getCategorySpending: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const monthExpenses = get().expenses.filter((e) => e.date.startsWith(targetMonth));
    const budget = get().budgets.find((b) => b.month === targetMonth);
    const catBudgets = { ...(get().recurringBudgets || {}), ...(budget?.categories || {}) };
    const sortedCategories = budget?.sortedCategories || [];
    const recurringCategories = budget?.recurringCategories || Object.keys(get().recurringBudgets || {});

    const spendingMap = new Map<string, { spent: number; count: number }>();

    for (const exp of monthExpenses) {
      const current = spendingMap.get(exp.categoryId) || { spent: 0, count: 0 };
      spendingMap.set(exp.categoryId, {
        spent: current.spent + exp.amount,
        count: current.count + 1,
      });
    }

    return get().categories.map((category) => {
      const stats = spendingMap.get(category.id) || { spent: 0, count: 0 };
      const catBudget = catBudgets[category.id] || 0;
      const percentage = catBudget > 0 ? Math.round((stats.spent / catBudget) * 100) : 0;
      const isSorted = sortedCategories.includes(category.id);
      const isRecurring =
        recurringCategories.includes(category.id) || Boolean(get().recurringBudgets?.[category.id]);

      return {
        category,
        spent: stats.spent,
        budget: catBudget,
        percentage,
        transactionCount: stats.count,
        isSorted,
        isRecurring,
      };
    });
  },

  getDailySpending: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const { daysInMonth } = getMonthStats(targetMonth);
    const monthExpenses = get().expenses.filter((e) => e.date.startsWith(targetMonth));

    const dailyMap = new Map<number, { spent: number; count: number }>();
    for (let i = 1; i <= daysInMonth; i++) {
      dailyMap.set(i, { spent: 0, count: 0 });
    }

    for (const exp of monthExpenses) {
      const dayNum = parseInt(exp.date.slice(8, 10), 10);
      if (dayNum >= 1 && dayNum <= daysInMonth) {
        const current = dailyMap.get(dayNum) || { spent: 0, count: 0 };
        dailyMap.set(dayNum, {
          spent: current.spent + exp.amount,
          count: current.count + 1,
        });
      }
    }

    return Array.from(dailyMap.entries()).map(([day, data]) => ({
      day,
      date: `${targetMonth}-${String(day).padStart(2, "0")}`,
      spent: data.spent,
      count: data.count,
    }));
  },

  getHistoricalTrends: (numMonths = 6) => {
    const current = parse(get().selectedMonth, "yyyy-MM", new Date());
    const trends: Array<{ month: string; label: string; spent: number; budget: number }> = [];

    for (let i = numMonths - 1; i >= 0; i--) {
      const mDate = subMonths(current, i);
      const mStr = format(mDate, "yyyy-MM");
      const label = format(mDate, "MMM yy");

      const monthExpenses = get().expenses.filter((e) => e.date.startsWith(mStr));
      const spent = monthExpenses.reduce((sum, e) => sum + e.amount, 0);

      const budget = get().budgets.find((b) => b.month === mStr);
      let totalBudget = budget?.total || 0;
      if (budget && (!totalBudget || totalBudget <= 0) && budget.categories) {
        totalBudget = Object.values(budget.categories).reduce((sum, v) => sum + v, 0);
      }

      trends.push({
        month: mStr,
        label,
        spent,
        budget: totalBudget,
      });
    }

    return trends;
  },

  getRecurringTimeline: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const allExpenses = get().expenses;
    const categories = get().categories;
    const catMap = new Map(categories.map((c) => [c.id, c]));

    // Find all recurring expenses in target month
    let recurringInMonth = allExpenses.filter(
      (e) => e.date.startsWith(targetMonth) && e.isRecurring
    );

    // If target month has no recurring expenses yet, project from existing recurring expenses
    if (recurringInMonth.length === 0) {
      const uniqueTemplates = new Map<string, Expense>();
      allExpenses
        .filter((e) => e.isRecurring)
        .forEach((e) => {
          const key = `${e.categoryId}-${e.note}`;
          if (!uniqueTemplates.has(key)) {
            uniqueTemplates.set(key, e);
          }
        });

      recurringInMonth = Array.from(uniqueTemplates.values()).map((t) => {
        const day = t.date.slice(8, 10);
        return {
          ...t,
          id: `proj-${t.id}-${targetMonth}`,
          date: `${targetMonth}-${day}`,
        };
      });
    }

    const todayStr = getTodayDateStr();
    const todayMonth = todayStr.slice(0, 7);
    const todayDay = parseInt(todayStr.slice(8, 10), 10);

    // Map historical recurring bills from prior months by normalized merchant note to detect price hikes
    const normalizeBillName = (note: string) =>
      (note || "").replace(/\s*\(Recurring\)\s*/i, "").trim().toLowerCase();

    const priorRecurringByNote = new Map<string, number>();
    allExpenses
      .filter((e) => e.isRecurring && e.date.slice(0, 7) < targetMonth)
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .forEach((e) => {
        const key = `${e.categoryId}:${normalizeBillName(e.note)}`;
        if (e.amount > 0) {
          priorRecurringByNote.set(key, e.amount);
        }
      });

    const items: RecurringTimelineItem[] = recurringInMonth
      .map((exp) => {
        const cat = catMap.get(exp.categoryId) || {
          id: exp.categoryId,
          name: "Uncategorized",
          color: "#0D0D0C",
          icon: "CircleDot",
        };

        const day = parseInt(exp.date.slice(8, 10), 10) || 1;

        let defaultCleared = false;
        let daysUntil = 0;

        if (targetMonth < todayMonth) {
          defaultCleared = true;
          daysUntil = -1;
        } else if (targetMonth > todayMonth) {
          defaultCleared = false;
          daysUntil = 10;
        } else {
          daysUntil = day - todayDay;
          defaultCleared = day <= todayDay;
        }

        const isCleared = get().isRecurringCleared(
          targetMonth,
          exp.id,
          defaultCleared
        );

        let status: "cleared" | "today" | "upcoming" = "upcoming";
        if (isCleared) {
          status = "cleared";
        } else if (daysUntil === 0) {
          status = "today";
        } else {
          status = "upcoming";
        }

        const lookupKey = `${exp.categoryId}:${normalizeBillName(exp.note || cat.name)}`;
        const previousAmount = priorRecurringByNote.get(lookupKey);
        const hasPriceHike =
          previousAmount !== undefined &&
          previousAmount > 0 &&
          exp.amount > previousAmount;
        const priceHikeAmount = hasPriceHike
          ? Math.round((exp.amount - previousAmount) * 100) / 100
          : undefined;
        const priceHikePercent =
          hasPriceHike && previousAmount
            ? Math.round(((exp.amount - previousAmount) / previousAmount) * 100)
            : undefined;

        return {
          id: exp.id,
          expenseId: exp.id,
          note: exp.note || cat.name,
          amount: exp.amount,
          categoryId: exp.categoryId,
          category: cat,
          paymentMethod: exp.paymentMethod,
          date: exp.date,
          day,
          isCleared,
          status,
          daysUntil,
          previousAmount: hasPriceHike ? previousAmount : undefined,
          priceHikeAmount,
          priceHikePercent,
        };
      })
      .sort((a, b) => a.day - b.day);

    const totalCommitted = items.reduce((sum, item) => sum + item.amount, 0);
    const clearedAmount = items
      .filter((item) => item.isCleared)
      .reduce((sum, item) => sum + item.amount, 0);
    const pendingAmount = items
      .filter((item) => !item.isCleared)
      .reduce((sum, item) => sum + item.amount, 0);

    const totalCount = items.length;
    const clearedCount = items.filter((item) => item.isCleared).length;
    const pendingCount = items.filter((item) => !item.isCleared).length;
    const percentageCleared =
      totalCommitted > 0 ? Math.round((clearedAmount / totalCommitted) * 100) : 0;

    const hikedItems = items.filter((item) => (item.priceHikeAmount || 0) > 0);
    const priceHikeCount = hikedItems.length;
    const totalPriceHikeImpact = hikedItems.reduce(
      (sum, item) => sum + (item.priceHikeAmount || 0),
      0
    );

    return {
      items,
      summary: {
        totalCommitted,
        clearedAmount,
        pendingAmount,
        totalCount,
        clearedCount,
        pendingCount,
        percentageCleared,
        priceHikeCount,
        totalPriceHikeImpact,
      },
    };
  },

  getSafeToSpend: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const incomes = get().incomes;
    const monthlyIncome = incomes[targetMonth] || incomes.default || 25000;
    const paydayDay = get().paydayDay || 25;

    // 1. Fixed commitments (debit orders, contracts, recurring subscriptions + ring-fenced savings/Stokvel goals)
    const timeline = get().getRecurringTimeline(targetMonth);
    const savingsSummary = get().getSavingsSummary();
    const ringFencedSavings = savingsSummary.totalMonthlyRingFenced;
    const fixedCommitments = timeline.summary.totalCommitted + ringFencedSavings;
    const pendingCommitments = timeline.summary.pendingAmount + ringFencedSavings;
    const clearedCommitments = timeline.summary.clearedAmount;
    const fixedCommitmentsCount = timeline.summary.totalCount;

    // 2. Spending so far in the month
    const monthExpenses = get().expenses.filter((e) => e.date.startsWith(targetMonth));
    const nonRecurringExpenses = monthExpenses.filter((e) => !e.isRecurring);
    const nonRecurringSpent = nonRecurringExpenses.reduce((sum, e) => sum + e.amount, 0);
    const totalSpent = monthExpenses.reduce((sum, e) => sum + e.amount, 0);

    // 3. Living category budgets
    const budget = get().budgets.find((b) => b.month === targetMonth);
    const catBudgets = { ...(get().recurringBudgets || {}), ...(budget?.categories || {}) };
    let budgetedLiving = 0;
    for (const [catId, limit] of Object.entries(catBudgets)) {
      if (limit > 0 && catId !== "cat-debt" && catId !== "cat-subscriptions") {
        budgetedLiving += limit;
      }
    }

    // 4. Safe-to-Spend Pools
    const safeToSpendPool = Math.max(0, monthlyIncome - fixedCommitments);
    const safeToSpendRemaining = safeToSpendPool - nonRecurringSpent;

    // 5. Days calculations
    const { daysInMonth, daysPassed } = getMonthStats(targetMonth);
    const todayStr = getTodayDateStr();
    const currentMonth = getCurrentMonthStr();
    const todayDay = parseInt(todayStr.slice(8, 10), 10) || 1;

    let daysRemaining = 1;
    let daysUntilPayday = 0;

    if (targetMonth === currentMonth) {
      daysRemaining = Math.max(1, daysInMonth - todayDay + 1);
      if (todayDay <= paydayDay) {
        daysUntilPayday = paydayDay - todayDay;
      } else {
        daysUntilPayday = daysInMonth - todayDay + paydayDay;
      }
    } else if (targetMonth < currentMonth) {
      daysRemaining = 0;
      daysUntilPayday = 0;
    } else {
      daysRemaining = daysInMonth;
      daysUntilPayday = paydayDay;
    }

    // 6. Daily Free Allowance
    const dailyAllowance =
      daysRemaining > 0
        ? Math.round((safeToSpendRemaining / daysRemaining) * 100) / 100
        : safeToSpendRemaining;

    // 7. Status
    let status: "comfortable" | "balanced" | "tight" | "overspent" = "comfortable";
    if (safeToSpendRemaining < 0) {
      status = "overspent";
    } else if (dailyAllowance < 75) {
      status = "tight";
    } else if (dailyAllowance < 200) {
      status = "balanced";
    } else {
      status = "comfortable";
    }

    return {
      month: targetMonth,
      monthlyIncome,
      fixedCommitments,
      pendingCommitments,
      clearedCommitments,
      budgetedLiving,
      nonRecurringSpent,
      totalSpent,
      safeToSpendPool,
      safeToSpendRemaining,
      dailyAllowance,
      daysRemaining,
      daysPassed,
      daysInMonth,
      paydayDay,
      daysUntilPayday,
      status,
      fixedCommitmentsCount,
      ringFencedSavings,
    };
  },

  getCashFlowCalendar: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const { daysInMonth } = getMonthStats(targetMonth);
    const incomes = get().incomes;
    const monthlyIncome = incomes[targetMonth] || incomes.default || 25000;
    const paydayDay = get().paydayDay || 25;
    const todayStr = getTodayDateStr();
    const isCurrentMonth = targetMonth === todayStr.slice(0, 7);
    const currentDayNum = isCurrentMonth ? parseInt(todayStr.slice(8, 10), 10) : -1;

    // 1. Gather all financial commitments
    const timeline = get().getRecurringTimeline(targetMonth);
    const debitOrders = timeline.items;
    const subscriptions = get().subscriptions.filter((s) => s.isActive);
    const debts = get().debts.filter((d) => !d.isPaidOff);
    const savings = get().savingsGoals.filter((g) => !g.isCompleted);
    const monthExpenses = get().expenses.filter(
      (e) => e.date.startsWith(targetMonth) && !e.isRecurring
    );

    // Initial buffer calculation (opening balance from previous cycle)
    const startingBalance = Math.round(monthlyIncome * 0.18);
    let runningBalance = startingBalance;

    let lowestBalance = Infinity;
    let lowestBalanceDate = `${targetMonth}-01`;
    let lowestBalanceDay = 1;
    let tightDaysCount = 0;
    let heavyOutflowDaysCount = 0;
    let totalInflows = 0;
    let totalOutflows = 0;

    const days: CashFlowDay[] = [];

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${targetMonth}-${String(day).padStart(2, "0")}`;
      let dateObj: Date;
      try {
        dateObj = parse(dateStr, "yyyy-MM-dd", new Date());
      } catch {
        dateObj = new Date();
      }
      const dayOfWeek = format(dateObj, "EEE");
      const isCurrentDay = isCurrentMonth && day === currentDayNum;
      const isPast = isCurrentMonth ? day < currentDayNum : targetMonth < todayStr.slice(0, 7);
      const isPayday = day === paydayDay;

      const events: CashFlowEvent[] = [];

      // A. Salary on Payday
      if (isPayday) {
        events.push({
          id: `salary-${dateStr}`,
          type: "salary",
          title: "Take-Home Salary",
          amount: monthlyIncome,
          isIncome: true,
          category: "Income",
        });
      }

      // B. Debit Orders on this day
      for (const bill of debitOrders) {
        if (bill.day === day) {
          events.push({
            id: `debit-${bill.id}`,
            type: "debit_order",
            title: bill.note,
            amount: bill.amount,
            isIncome: false,
            category: bill.category?.name || "Bills",
            isCleared: bill.isCleared,
          });
        }
      }

      // C. Subscriptions on this day (avoid duplicate if note matches)
      for (const sub of subscriptions) {
        if (sub.billingDay === day) {
          const alreadyInDebit = events.some(
            (ev) => ev.title.toLowerCase().includes(sub.name.toLowerCase())
          );
          if (!alreadyInDebit) {
            events.push({
              id: `sub-${sub.id}-${day}`,
              type: "subscription",
              title: sub.name,
              amount: sub.monthlyAmount,
              isIncome: false,
              category: sub.category,
            });
          }
        }
      }

      // D. Debt Repayments on this day (defaults to 1st or custom dueDay)
      for (const debt of debts) {
        const debtDay = debt.dueDay || 1;
        if (debtDay === day) {
          events.push({
            id: `debt-${debt.id}-${day}`,
            type: "debt",
            title: `${debt.name} Instalment`,
            amount: debt.monthlyAmount,
            isIncome: false,
            category: "Debt Financing",
          });
        }
      }

      // E. Savings Goals / Stokvel on this day (defaults to paydayDay or 25th)
      for (const goal of savings) {
        const goalDay = goal.dueDay || paydayDay;
        if (goalDay === day && goal.monthlyContribution > 0) {
          events.push({
            id: `savings-${goal.id}-${day}`,
            type: "savings",
            title: `${goal.name} Contribution`,
            amount: goal.monthlyContribution,
            isIncome: false,
            category: "Savings Vault",
          });
        }
      }

      // F. Variable expenses or planned purchases on this date
      for (const exp of monthExpenses) {
        const expDay = parseInt(exp.date.slice(8, 10), 10);
        if (expDay === day) {
          events.push({
            id: exp.id,
            type: exp.isPlanned ? "planned_purchase" : "expense",
            title: exp.note || "Expense",
            amount: exp.amount,
            isIncome: false,
            category: exp.categoryId,
          });
        }
      }

      // Calculate totals for this day
      let dayInflows = 0;
      let dayOutflows = 0;
      for (const ev of events) {
        if (ev.isIncome) {
          dayInflows += ev.amount;
        } else {
          dayOutflows += ev.amount;
        }
      }

      totalInflows += dayInflows;
      totalOutflows += dayOutflows;
      const netChange = dayInflows - dayOutflows;
      runningBalance += netChange;

      // Track lowest balance and tight days
      if (runningBalance < lowestBalance) {
        lowestBalance = runningBalance;
        lowestBalanceDate = dateStr;
        lowestBalanceDay = day;
      }

      const isLowBuffer = runningBalance < Math.max(1500, Math.round(monthlyIncome * 0.08));
      const isHeavyDrain = dayOutflows >= Math.max(3000, Math.round(monthlyIncome * 0.15));
      const isTight = (isLowBuffer || isHeavyDrain) && !isPayday;

      if (isTight) tightDaysCount++;
      if (isHeavyDrain) heavyOutflowDaysCount++;

      let tightReason: string | undefined;
      if (isLowBuffer) {
        tightReason = "Low cash buffer (< R1,500)";
      } else if (isHeavyDrain) {
        tightReason = `Heavy clustered outlays (-R${dayOutflows.toLocaleString()})`;
      }

      days.push({
        dayNumber: day,
        dateStr,
        dayOfWeek,
        isCurrentDay,
        isPast,
        isPayday,
        events,
        inflowTotal: dayInflows,
        outflowTotal: dayOutflows,
        netChange,
        projectedClosingBalance: runningBalance,
        isTight,
        tightReason,
      });
    }

    return {
      month: targetMonth,
      startingBalance,
      projectedEndingBalance: runningBalance,
      totalInflows,
      totalOutflows,
      lowestBalance: lowestBalance === Infinity ? startingBalance : lowestBalance,
      lowestBalanceDate,
      lowestBalanceDay,
      tightDaysCount,
      heavyOutflowDaysCount,
      days,
    };
  },

  getFinancialHealthScore: (month?: string) => {
    const targetMonth = month || get().selectedMonth;
    const monthSummary = get().getMonthSummary(targetMonth);
    const savingsSummary = get().getSavingsSummary();
    const debtSummary = get().getDebtSummary();
    const subSummary = get().getSubscriptionSummary();
    const timeline = get().getRecurringTimeline(targetMonth);

    const userSalary = (get().currentUser as any)?.monthlySalary || (get().currentUser as any)?.takeHomeSalary;
    const monthIncome = get().incomes[targetMonth] || userSalary || 25000;
    const isIncomeSet = Boolean(get().incomes[targetMonth] || userSalary);
    const hasPaydayDay = Boolean(get().paydayDay || (get().currentUser as any)?.paydayDay);

    const emergencyFundTotal = get().savingsGoals
      .filter((g) => g.vaultType === "emergency")
      .reduce((sum, g) => sum + g.savedAmount, 0);

    return computeFinancialHealthScore({
      monthIncome,
      savingsMonthly: savingsSummary.totalMonthlyRingFenced,
      emergencyFundTotal,
      debtMonthly: debtSummary.totalMonthly,
      debitOrdersMonthly: timeline.summary.totalCommitted,
      subscriptionsMonthly: subSummary.totalMonthly,
      totalBudget: monthSummary.totalBudget,
      totalSpent: monthSummary.totalSpent,
      isIncomeSet,
      hasPaydayDay,
      currencySymbol: "R",
    });
  },

  getEditorialStory: (month?: string) => {
    const targetMonth =
      month || get().storyMonth || format(subMonths(new Date(), 1), "yyyy-MM");
    return computeEditorialStory({
      targetMonth,
      expenses: get().expenses,
      categories: get().categories,
      budgets: get().budgets,
      recurringBudgets: get().recurringBudgets,
      debts: get().debts,
      incomes: get().incomes,
      currency: get().currency,
    });
  },
}));
