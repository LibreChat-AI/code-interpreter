// Runs before the document program. The dynamic loader only warns about a library that it cannot
// load, so the job ends here unless seal.c left its mark. The guard starts with no variables.
if (process.env.EXTRACTION_SEALED !== '1') process.exit(125);
