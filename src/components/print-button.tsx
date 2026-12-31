"use client";
import { Button } from "@/components/ui/button";

export function PrintButton() {
  return (
    <Button variant="outline" size="sm" type="button" onClick={() => window.print()}>
      Печать или PDF
    </Button>
  );
}
