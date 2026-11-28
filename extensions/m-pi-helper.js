export default function (pi) {
  pi.registerCommand("m-pi:reload", {
    description: "Reload pi resources (m-pi)",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
}
