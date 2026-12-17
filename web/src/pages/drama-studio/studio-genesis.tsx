import { CheckCircle2, Circle, CircleAlert, Clock3, Loader2, PauseCircle, PlayCircle } from "lucide-react";

import { deriveGenesisSteps, type StudioGenesisInput } from "./studio-genesis-model";
import "./studio-genesis.css";

const icons = {
    idle: Circle, done: CheckCircle2, active: Loader2, queued: Clock3, failed: CircleAlert,
    paused: PauseCircle, cancelled: Circle, unavailable: CircleAlert, draft: PlayCircle,
    accepted: Clock3, submitting: Clock3, checking: Clock3, ready: Clock3,
};

export function StudioGenesis(props: StudioGenesisInput & { onRefresh: () => void; onStart: () => void; onRetry?: () => void; retryDisabled?: boolean }) {
    const { progress } = props;
    const Icon = icons[progress.state];
    return (
        <div className="drama-genesis" data-studio-genesis={progress.state}>
            <div className="drama-genesis-card">
                {progress.state === "active" ? (
                    <div className="drama-genesis-orb" aria-hidden data-studio-genesis-orb />
                ) : (
                    <Icon aria-hidden className={`mx-auto mb-4 size-12 ${progress.state === "failed" ? "text-rose-500" : progress.state === "draft" ? "text-primary" : "text-muted-foreground"}`} />
                )}
                <div role="status" aria-live="polite">
                    <h2 data-studio-genesis-heading>{progress.heading}</h2>
                    <p data-studio-genesis-description>{progress.description}</p>
                    {progress.state === "failed" && progress.failedJobId && !props.onRetry ? (
                        <p>可在底部队列或「待处理」查看详情。</p>
                    ) : null}
                </div>
                {progress.state === "draft" ? (
                    <button type="button" className="mt-2 h-10 rounded-md border border-primary/30 px-4 text-sm text-primary md:hidden" onClick={props.onStart}>
                        开始制作
                    </button>
                ) : progress.state === "failed" && props.onRetry ? (
                    <button type="button" className="mt-2 h-9 rounded-md border border-border px-3 text-xs hover:bg-muted" onClick={props.onRetry} disabled={props.retryDisabled}>
                        重试当前步骤
                    </button>
                ) : progress.state === "unavailable" || progress.state === "accepted" ? (
                    <button type="button" className="mt-2 h-9 rounded-md border border-border px-3 text-xs hover:bg-muted" onClick={props.onRefresh}>
                        刷新状态
                    </button>
                ) : null}
                <div className="drama-genesis-steps">
                    {deriveGenesisSteps(props).map(({ key, state, label }) => {
                        const StepIcon = icons[state];
                        return (
                            <div key={key} data-studio-genesis-step={key} data-step-state={state}
                                className={`drama-genesis-step is-${state}`}>
                                <StepIcon className="size-4" aria-hidden />
                                {label}
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
