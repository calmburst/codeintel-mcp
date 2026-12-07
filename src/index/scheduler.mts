import { log } from '../core/log.mjs';
// Idle-watermark планировщик (§9.2). Гасит и одиночную правку, и bulk-шторм одним контрактом:
// пересборка стартует только после периода тишины ~3с; накопленное множество путей идёт одним батчем;
// не более одного прогона на репозиторий; новое событие во время ожидания перезапускает таймер.
export class IdleScheduler {
    watermarkMs: number;
    run: (paths: string[]) => Promise<void> | void;
    pending: Set<string>;
    timer: NodeJS.Timeout | null;
    running: boolean;
    runs: number;
    failure: Error | null = null;
    _idleResolvers: Array<{ resolve: () => void; reject: (error: Error) => void }>;

    constructor({ watermarkMs = 3000, run }: { watermarkMs?: number; run: (paths: string[]) => Promise<void> | void }) {
        this.watermarkMs = watermarkMs;
        this.run = run; // async (paths[]) => void
        this.pending = new Set();
        this.timer = null;
        this.running = false;
        this.runs = 0; // счётчик фактических прогонов (для тестов/метрик)
        this._idleResolvers = [];
    }

    // Зарегистрировать изменённый путь и (пере)взвести watermark-таймер.
    notify(path: string) {
        this.failure = null;
        if (path) this.pending.add(path);
        this._arm();
    }

    _arm() {
        if (this.timer) clearTimeout(this.timer); // отмена ещё не стартовавшего прогона + рестарт таймера
        this.timer = setTimeout(() => this._fire(), this.watermarkMs);
        if (this.timer.unref) this.timer.unref();
    }

    async _fire() {
        this.timer = null;
        if (this.running) {
            // Прогон уже идёт — новые пути уйдут следующим батчем; перевзвести таймер.
            this._arm();
            return;
        }
        if (this.pending.size === 0) {
            this._signalIdle();
            return;
        }
        this.failure = null;
        const batch = [...this.pending];
        this.pending = new Set(); // снимок батча; новые события копятся заново
        this.running = true;
        this.runs++;
        try {
            await this.run(batch);
            this.failure = null;
        } catch (error) {
            this.failure = error instanceof Error ? error : new Error(String(error));
            log.warn('idle reindex failed', this.failure.message);
            for (const path of batch) this.pending.add(path);
            this._signalIdle();
        } finally {
            this.running = false;
            if (this.pending.size > 0 && !this.failure) this._arm();
            else this._signalIdle();
        }
    }

    _signalIdle() {
        const r = this._idleResolvers;
        this._idleResolvers = [];
        for (const waiter of r) { if (this.failure) waiter.reject(this.failure); else waiter.resolve(); }
    }

    // Дождаться, пока очередь опустеет и прогоны завершатся (для тестов).
    waitIdle() {
        if (this.failure && !this.timer && !this.running) return Promise.reject(this.failure);
        if (!this.running && this.pending.size === 0 && !this.timer) return Promise.resolve();
        return new Promise<void>((resolve, reject) => this._idleResolvers.push({ resolve, reject }));
    }

    stop() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
}
