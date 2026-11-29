declare module "dmn-moddle" {
  export class DmnModdle {
    fromXML(
      xml: string,
      root: "dmn:Definitions",
      options: { readonly lax: false },
    ): Promise<{
      readonly rootElement: unknown;
      readonly warnings: readonly unknown[];
    }>;
    toXML(root: unknown): Promise<{ readonly xml: string }>;
  }
}
