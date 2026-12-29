import { useId } from "react";
import { Symbol } from "./Symbol";
import airtable from "../assets/mcp/airtable.svg?raw";
import asana from "../assets/mcp/asana.svg?raw";
import atlassian from "../assets/mcp/atlassian.svg?raw";
import canva from "../assets/mcp/canva.svg?raw";
import cloudflare from "../assets/mcp/cloudflare.svg?raw";
import context7 from "../assets/mcp/context7.svg?raw";
import figma from "../assets/mcp/figma.svg?raw";
import github from "../assets/mcp/github.svg?raw";
import gitlab from "../assets/mcp/gitlab.svg?raw";
import hubspot from "../assets/mcp/hubspot.svg?raw";
import huggingface from "../assets/mcp/huggingface.svg?raw";
import intercom from "../assets/mcp/intercom.svg?raw";
import linear from "../assets/mcp/linear.svg?raw";
import monday from "../assets/mcp/monday.svg?raw";
import neon from "../assets/mcp/neon.svg?raw";
import notion from "../assets/mcp/notion.svg?raw";
import paypal from "../assets/mcp/paypal.svg?raw";
import posthog from "../assets/mcp/posthog.svg?raw";
import prisma from "../assets/mcp/prisma.svg?raw";
import railway from "../assets/mcp/railway.svg?raw";
import sentry from "../assets/mcp/sentry.svg?raw";
import slack from "../assets/mcp/slack.svg?raw";
import stripe from "../assets/mcp/stripe.svg?raw";
import supabase from "../assets/mcp/supabase.svg?raw";
import todoist from "../assets/mcp/todoist.svg?raw";
import vercel from "../assets/mcp/vercel.svg?raw";
import wix from "../assets/mcp/wix.svg?raw";
import zapier from "../assets/mcp/zapier.svg?raw";

const LOGOS: Record<string, string> = {
  airtable,
  asana,
  atlassian,
  canva,
  cloudflare,
  context7,
  figma,
  github,
  gitlab,
  hubspot,
  huggingface,
  intercom,
  linear,
  monday,
  neon,
  notion,
  paypal,
  posthog,
  prisma,
  railway,
  sentry,
  slack,
  stripe,
  supabase,
  todoist,
  vercel,
  wix,
  zapier,
};

/** Real brand mark for a known MCP template. Custom, HTTP, and local stay generic. */
export function McpMark({ id, className = "size-8" }: { id: string; className?: string }) {
  const logo = LOGOS[id];
  if (!logo) return <GenericMark id={id} className={className} />;
  return (
    <span
      className={`relative inline-block shrink-0 overflow-hidden rounded-[7px] bg-[#f4f4f5] shadow-[inset_0_0_0_1px_rgb(0_0_0/0.12)] ${className}`}
    >
      <LogoSvg raw={logo} />
    </span>
  );
}

function LogoSvg({ raw }: { raw: string }) {
  const uid = useId().replace(/:/g, "");
  const html = raw
    .replace(/<\?xml[^>]*\?>/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/\s(?:width|height)="[^"]*"/g, "")
    .replace(
      /<svg\b([^>]*)>/,
      `<svg$1 width="100%" height="100%" preserveAspectRatio="xMidYMid meet" style="display:block;width:100%;height:100%">`,
    )
    .replace(/\bid="([^"]+)"/g, `id="${uid}-$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${uid}-$1)`);
  return (
    <span
      className="absolute inset-[12%] [&_svg]:block [&_svg]:h-full [&_svg]:w-full"
      aria-hidden
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function GenericMark({ id, className }: { id: string; className: string }) {
  const symbol = id === "stdio" ? "terminal" : id === "custom" ? "plus" : "globe";
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[8px] bg-[#1c1c1c] text-white ${className}`}
      aria-hidden
    >
      <Symbol name={symbol} className="size-4" />
    </span>
  );
}

