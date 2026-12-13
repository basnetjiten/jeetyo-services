import { Injectable } from '@nestjs/common';
import { getKathmanduDate } from '@app/common/constants/economy.constants';
import { ArcadeRepository, BonusChanceGame, BonusChancesRepository, GameplayState } from '@app/data-access';
import {
  buildScratchGrid,
  buildSlotReels,
  CupsRoundConfig,
  DEFAULT_CUPS_ROUNDS,
  DEFAULT_SLOT_SYMBOLS,
  generateCupsRounds,
  ODDS_METHOD,
  Rand,
  cryptoRand,
  withProbabilities,
} from './arcade.engine';

interface ScratchRules {
  enabled: boolean;
  card_cost: number;
  daily_limit: number;
}

interface BetRules {
  enabled: boolean;
  bet_options: number[];
  default_bet: number;
  daily_limit: number;
}

interface CupsRules extends BetRules {
  multipliers: number[];
  rounds: CupsRoundConfig[];
}

const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const nums = (v: unknown, fallback: number[]) =>
  Array.isArray(v) && v.length ? v.map(Number).filter(Number.isFinite) : fallback;

/** Scratch Card, Mega Slots and Three Cups. Draws and coin movements live in the rpc_* functions. */
@Injectable()
export class ArcadeService {
  /** Overridable in tests. */
  rand: Rand = cryptoRand;

  constructor(
    private readonly repo: ArcadeRepository,
    private readonly bonusChances: BonusChancesRepository,
  ) {}

  /** Merge the database-authoritative play count, bonus balance and cooldown into game state. */
  private withGameplay<T extends { daily_limit: number }>(
    rules: T,
    bonus: number,
    gameplay: GameplayState | null | undefined,
  ): T & { bonus_chances_today: number } & Partial<GameplayState> {
    const withBonus = { ...rules, daily_limit: rules.daily_limit + bonus, bonus_chances_today: bonus };
    if (!gameplay) return withBonus;
    return {
      ...withBonus,
      ...gameplay,
      daily_limit: gameplay.total_plays_limit,
      bonus_chances_today: gameplay.bonus_chances_granted_today,
    };
  }

  private gameplayState(userId: string, game: BonusChanceGame) {
    return this.bonusChances.gameplayState(userId, game);
  }

  // ── Scratch ───────────────────────────────────────────────────────────────
  private async scratchRules(): Promise<ScratchRules> {
    const r = await this.repo.getRules<ScratchRules>('scratch_rules');
    return {
      enabled: r.enabled !== false,
      card_cost: num(r.card_cost, 20),
      daily_limit: Math.max(10, num(r.daily_limit, 10)),
    };
  }

  async scratchState(userId: string) {
    const [base, used, prizes, bonus, gameplay] = await Promise.all([
      this.scratchRules(),
      this.repo.countToday('scratch_plays', userId, getKathmanduDate()),
      this.repo.getScratchPrizes(),
      this.bonusChances.grantedToday(userId, 'scratch'),
      this.gameplayState(userId, 'scratch'),
    ]);
    const rules = this.withGameplay(base, bonus, gameplay);
    const playsToday = gameplay?.plays_used_today ?? used;
    return {
      ...rules,
      plays_today: playsToday,
      plays_remaining: gameplay?.plays_remaining ?? Math.max(0, rules.daily_limit - playsToday),
      top_prize: prizes.reduce((max, p) => Math.max(max, p.reward_coins), 0),
    };
  }

  async scratchOdds() {
    const [rules, prizes] = await Promise.all([this.scratchRules(), this.repo.getScratchPrizes()]);
    const { total, rows } = withProbabilities(prizes);
    const expected = rows.reduce((sum, r) => sum + r.reward_coins * r.probability, 0);
    return {
      method: ODDS_METHOD,
      card_cost: rules.card_cost,
      total_weight: total,
      expected_coins: Math.round(expected * 100) / 100,
      return_percent:
        rules.card_cost > 0 ? Math.round((expected / rules.card_cost) * 10000) / 100 : null,
      prizes: rows.map(({ label, symbol, reward_coins, weight, probability, percent }) => ({
        label,
        symbol,
        reward_coins,
        weight,
        probability,
        percent,
      })),
    };
  }

  async buyScratch(userId: string) {
    const result = await this.repo.buyScratch(userId);
    const [prizes, gameplayState] = await Promise.all([
      this.repo.getScratchPrizes(),
      this.gameplayState(userId, 'scratch'),
    ]);
    return {
      ...result,
      grid: buildScratchGrid(result.symbol, prizes, this.rand),
      ...(gameplayState ? { gameplay_state: gameplayState } : {}),
    };
  }

  // ── Slots ─────────────────────────────────────────────────────────────────
  private async slotRules(): Promise<BetRules> {
    const r = await this.repo.getRules<BetRules>('slots_rules');
    const bet_options = nums(r.bet_options, [10, 25, 50, 100]);
    return {
      enabled: r.enabled !== false,
      bet_options,
      default_bet: bet_options.includes(num(r.default_bet, -1))
        ? num(r.default_bet, -1)
        : bet_options[0],
      daily_limit: Math.max(10, num(r.daily_limit, 10)),
    };
  }

  private async slotSymbols(): Promise<string[]> {
    const table = await this.repo.getSlotPaytable();
    const fromTable = table.map((r) => r.symbol).filter((s): s is string => !!s);
    return [...new Set([...DEFAULT_SLOT_SYMBOLS, ...fromTable])];
  }

  async slotsState(userId: string) {
    const [base, used, table, symbols, bonus, gameplay] = await Promise.all([
      this.slotRules(),
      this.repo.countToday('slot_spins', userId, getKathmanduDate()),
      this.repo.getSlotPaytable(),
      this.slotSymbols(),
      this.bonusChances.grantedToday(userId, 'slots'),
      this.gameplayState(userId, 'slots'),
    ]);
    const rules = this.withGameplay(base, bonus, gameplay);
    const playsUsed = gameplay?.plays_used_today ?? used;
    return {
      ...rules,
      spins_today: playsUsed,
      spins_remaining: gameplay?.plays_remaining ?? Math.max(0, rules.daily_limit - playsUsed),
      symbols,
      paytable: table
        .filter((r) => r.symbol && r.multiplier > 0)
        .map(({ label, symbol, match_count, multiplier }) => ({
          label,
          symbol,
          match_count,
          multiplier,
        })),
    };
  }

  async slotsOdds() {
    const { total, rows } = withProbabilities(await this.repo.getSlotPaytable());
    const rtp = rows.reduce((sum, r) => sum + r.multiplier * r.probability, 0);
    const hit = rows.reduce((sum, r) => sum + (r.multiplier > 0 ? r.probability : 0), 0);
    return {
      method: ODDS_METHOD,
      total_weight: total,
      return_percent: Math.round(rtp * 10000) / 100,
      hit_percent: Math.round(hit * 10000) / 100,
      outcomes: rows.map(
        ({ label, symbol, match_count, multiplier, weight, probability, percent }) => ({
          label,
          symbol,
          match_count,
          multiplier,
          weight,
          probability,
          percent,
        }),
      ),
    };
  }

  async spinSlots(userId: string, bet: number) {
    const [result, symbols] = await Promise.all([
      this.repo.spinSlots(userId, bet),
      this.slotSymbols(),
    ]);
    const gameplayState = await this.gameplayState(userId, 'slots');
    return {
      ...result,
      reels: buildSlotReels(result, symbols, this.rand),
      ...(gameplayState ? { gameplay_state: gameplayState } : {}),
    };
  }

  // ── Three Cups ────────────────────────────────────────────────────────────
  private async cupsRules(): Promise<CupsRules> {
    const r = await this.repo.getRules<CupsRules>('cups_rules');
    const bet_options = nums(r.bet_options, [10, 25, 50, 100]);
    const multipliers = nums(r.multipliers, [1.5, 2.5, 5]);
    const rounds =
      Array.isArray(r.rounds) && r.rounds.length === multipliers.length
        ? r.rounds.map((x, i) => ({
            swaps: num(x?.swaps, DEFAULT_CUPS_ROUNDS[i]?.swaps ?? 8),
            swap_ms: num(x?.swap_ms, DEFAULT_CUPS_ROUNDS[i]?.swap_ms ?? 400),
          }))
        : multipliers.map(
            (_, i) => DEFAULT_CUPS_ROUNDS[Math.min(i, DEFAULT_CUPS_ROUNDS.length - 1)],
          );
    return {
      enabled: r.enabled !== false,
      bet_options,
      default_bet: bet_options.includes(num(r.default_bet, -1))
        ? num(r.default_bet, -1)
        : bet_options[0],
      daily_limit: Math.max(10, num(r.daily_limit, 10)),
      multipliers,
      rounds,
    };
  }

  async cupsState(userId: string) {
    const [base, used, bonus, gameplay] = await Promise.all([
      this.cupsRules(),
      this.repo.countToday('cups_sessions', userId, getKathmanduDate()),
      this.bonusChances.grantedToday(userId, 'cups'),
      this.gameplayState(userId, 'cups'),
    ]);
    const rules = this.withGameplay(base, bonus, gameplay);
    const { rounds, ...publicRules } = rules;
    const playsUsed = gameplay?.plays_used_today ?? used;
    return {
      ...publicRules,
      total_rounds: rounds.length,
      plays_today: playsUsed,
      plays_remaining: gameplay?.plays_remaining ?? Math.max(0, rules.daily_limit - playsUsed),
    };
  }

  async startCups(userId: string, bet: number) {
    const rules = await this.cupsRules();
    const result = await this.repo.startCups(userId, bet, generateCupsRounds(rules.rounds, this.rand));
    const gameplayState = await this.gameplayState(userId, 'cups');
    return { ...result, ...(gameplayState ? { gameplay_state: gameplayState } : {}) };
  }

  pickCup(userId: string, sessionId: string, cup: number) {
    return this.repo.pickCup(userId, sessionId, cup);
  }

  nextCupsRound(userId: string, sessionId: string) {
    return this.repo.nextCupsRound(userId, sessionId);
  }

  cashOutCups(userId: string, sessionId: string) {
    return this.repo.cashOutCups(userId, sessionId);
  }
}
