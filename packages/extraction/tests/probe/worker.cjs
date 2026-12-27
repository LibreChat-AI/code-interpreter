// Takes the place of the document program and runs machine code instead of a parser.
process.dlopen(
    { exports: {} },
    require('node:path').join(__dirname, 'probe.so')
);
