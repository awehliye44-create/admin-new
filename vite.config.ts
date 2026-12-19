import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import fs from "fs";
import path from "path";
import { componentTagger } from "lovable-tagger";

// https://vitejs.dev/config/

/**
 * GitHub Pages previously 301'd apex asset URLs to www.adminonecab.net.
 * Browsers keep those permanent redirects, so an unchanged hashed filename
 * still leaves the apex host and fails the module CORS check.
 * Every build output name carries this suffix so current pages request new URLs.
 */
export const ADMIN_ASSET_CACHE_BUST = "20261219";

function assertAdminAssetCacheBust(): Plugin {
  return {
    name: "admin-asset-cache-bust",
    closeBundle() {
      const assetsDir = path.resolve(__dirname, "dist/assets");
      if (!fs.existsSync(assetsDir)) {
        throw new Error("Admin build did not write dist/assets");
      }
      const stale = fs.readdirSync(assetsDir).filter((name) => {
        const ext = path.extname(name);
        if (!ext) return true;
        return !name.endsWith(`-${ADMIN_ASSET_CACHE_BUST}${ext}`);
      });
      if (stale.length > 0) {
        throw new Error(
          `Admin assets missing cache-bust suffix ${ADMIN_ASSET_CACHE_BUST}: ${stale.slice(0, 8).join(", ")}`,
        );
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: process.env.GITHUB_PAGES ? "/admin-new/" : "/",
  server: {
    host: "::",
    port: 8080,
  },
  plugins: [
    react(),
    mode === "development" && componentTagger(),
    assertAdminAssetCacheBust(),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    rollupOptions: {
      output: {
        entryFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}.js`,
        chunkFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}.js`,
        assetFileNames: `assets/[name]-[hash]-${ADMIN_ASSET_CACHE_BUST}[extname]`,
      },
    },
  },
}));
