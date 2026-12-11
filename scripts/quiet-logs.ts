/** First import in every operator script: keeps the console readable (warnings and errors only) unless LOG_LEVEL is set. */
process.env.LOG_LEVEL ??= "warn";
