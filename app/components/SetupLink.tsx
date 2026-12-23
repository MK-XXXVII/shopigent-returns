import { Link, useSearchParams } from "@remix-run/react";

// Keep the embedded context, not arbitrary redirect targets or admin query secrets.
export function useSetupPath() {
  const [params] = useSearchParams();
  return (path: "/" | "/settings" | "/policies" | "/?index") => {
    const query = new URLSearchParams();
    for (const key of ["shop", "host"]) {
      const value = params.get(key);
      if (value) query.set(key, value);
    }
    if (path === "/?index") return query.size ? `${path}&${query}` : path;
    if (path !== "/") query.set("setup", "1");
    return query.size ? `${path}?${query}` : path;
  };
}

export function SetupLink() {
  const [params] = useSearchParams();
  const path = useSetupPath();
  return params.get("setup") === "1" ? <p><Link to={path("/")}>← Return to setup</Link></p> : null;
}
