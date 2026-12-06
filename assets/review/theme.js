// Runs before the page paints. The page opens light; dark is a choice made in Settings.
try {
  if (localStorage.getItem("clipsfarm-theme") === "dark") document.documentElement.dataset.theme = "dark";
} catch (e) {
  /* storage blocked: stay light */
}
