import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { studioNavigationParams } from "./studio-director-asset";

/** A default selection fills holes; it is never a replacement of a user's newer view. */
export function defaultStudioSelection(current: URLSearchParams, renderedDramaId: string | null,
    resolvedDramaId: string | null, defaultEpisodeId?: string): URLSearchParams | null {
    // A project selection can be pending while the previous project's reads finish.
    if (!resolvedDramaId || current.get("dramaId") !== renderedDramaId) return null;
    const changesDrama = resolvedDramaId !== renderedDramaId;
    if (!changesDrama && (current.get("episodeId") || !defaultEpisodeId)) return null;
    const next = studioNavigationParams(current);
    if (changesDrama) {
        next.set("dramaId", resolvedDramaId);
        next.delete("episodeId");
    }
    if (!next.get("episodeId") && defaultEpisodeId) next.set("episodeId", defaultEpisodeId);
    return next;
}

/** Workspace navigation preserves the newest URL episode even while its
 * data is loading and the header still renders a fallback episode. */
export function studioWorkspaceSelection(current:URLSearchParams,dramaId:string,renderedEpisodeId:string,workspace:string,focus?:{kind:"shot";id:string}){
    if(current.get("dramaId")&&current.get("dramaId")!==dramaId)return null;
    const params=studioNavigationParams(current);
    params.delete("studioTab");params.delete("studioSection");
    params.set("dramaId",dramaId);
    const episodeId=current.get("episodeId")||renderedEpisodeId;
    params.set("episodeId",episodeId);
    params.set("workspace",workspace);
    // A stale detail's shot must never be carried into the newly selected episode.
    if(focus&&episodeId===renderedEpisodeId)params.set("target",focus.kind+":"+focus.id);
    return params;
}

type QueryChange = (current: URLSearchParams) => URLSearchParams | null;

/** React Router's functional setSearchParams does not queue multiple calls made
 * before a render. Compose deltas on our latest requested search, then let each
 * committed route (including browser back/forward) re-establish the baseline. */
export function useStudioQueryNavigation() {
    const [query, setQuery] = useSearchParams();
    const location = useLocation();
    const latest = useRef(query);
    useLayoutEffect(() => { latest.current = query; }, [query, location.key]);
    const updateQuery = useCallback((change: QueryChange, options?: { replace?: boolean }) => {
        const next = change(latest.current);
        if (!next || latest.current.toString() === next.toString()) return;
        latest.current = next;
        setQuery(next, options);
    }, [setQuery]);
    return [query, updateQuery] as const;
}
