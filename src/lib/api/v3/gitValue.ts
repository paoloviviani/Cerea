/** A value git would otherwise read as one of its options. */
export const notAnOption = (value: string) => !value.startsWith("-");
export const NOT_AN_OPTION = "Cannot start with `-`.";
